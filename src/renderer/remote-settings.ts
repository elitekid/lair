/**
 * Remote settings.
 * Local windows have three remote sections. Using this computer from another device includes setup (allow remote access, choose a connection method, add a device and next steps),
 * devices, remote screen control, away behavior and troubleshooting. Another section connects to other computers. Remote windows split host settings (connected host) from device settings
 * (current host, registered hosts, adding a host and returning to this computer). Omit connection passwords, recovery codes, emergency locking and security history.
 * Redraw sections independently and preserve sections under interaction.
 */
import { t as startText } from '../shared/i18n/start.js';
import jsQR from 'jsqr';
import qrcode from 'qrcode-generator';
import type { Approval } from '../shared/approval.js';
import { answeredSource } from '../logic/answered-source.js';
import { isEngineOn } from '../logic/engines.js';
import type { DeviceView, RemoteCheck, RemoteConnection, RemoteHostAction, RemoteHostEntry, RemoteHostResult, RemoteStatus } from '../remote/shared.js';
import { channelOrigin, GUEST_FEATURE_HOST_ADMIN, guestChannelOrigin, guestTunnelOfAddress, isChannelOrigin, isSshTunnelOrigin, normalizePairCode, parsePairLink, type PairLinkProblem, shortHostId, sshHttpMode, tunnelOfAddress, webBrowserName, webOpenUrl } from '../remote/shared.js';
import { fillDiagnosis, type DiagnosisStep } from '../remote/diagnosis.js';
import { addressTunnels, listenFailed, reachableAddresses, reachableWebOrigins, webOriginTunnels } from '../remote/reachable.js';
import { DISCOVERY_PORTS, DEFAULT_TAILSCALE_SERVE_PORT, returnAddress, isValidServePort, reachDiagnosis, routeGuide } from '../remote/route-guide.js';
import { legacyReachCert } from './backend-text.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { refuseUntilTerms } from './terms-gate.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { remoteBlockedText, remoteEnableNotice, remoteListenFailures, remoteListenText, remoteProblemText } from './remote-status-text.js';
import { closeRemoteScreen, openRemoteScreen } from './remote-screen.js';
import { CONNECTION_INFO_EVENT, switchWindowTo } from './remote-switcher.js';
import { leaveRemoteScreen, onSettingsClose, onSettingsPageVisibility, onSettingsShown, openDeviceSettingsOverBlock, registerSettingsDraft, revealSetting, setRemoteBlocked, setSettingsHostName, settingsPageNow, settingsPageVisible } from './settings-view.js';
import { icon } from './icon-render.js';
import { clearRowSave, paintRowSaves, runRowSave, settleRowSave } from './inline-save.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { hostFeaturesKnown, hostSupports, onHostFeaturesChange } from './host-features.js';
import { tailscaleServeCommand } from '../remote/route-guide.js';
import { ensureTsServeRead, registerTsServeMenu, tsServeIsOn, tsServeKey, tsServeRow, type TsServeDeps } from './remote-tailscale-serve.js';
import { stopTsWait, tsConnectGuard, tsHumanBox, tsWaitKey, tsWaitKindOf, type TsOwner, type TsStepContext } from './remote-tailscale-steps.js';
import { armAutoPair, chooseInviteRoute, disarmAutoPair, ensureWizardReads, runAutoPair, selectedRoute, selectRoute, sshKeysSection, stopWizard, wizardKey, wizardRows, wizardRunning, type RouteView, type WizardDeps } from './remote-wizard.js';
import { cloudflareSection } from './remote-cloudflare.js';
import { intentRows, showInvite, type IntentDeps } from './remote-intent.js';
import { progressList, type ProgressFail } from './remote-connect-progress.js';
import { registerSshKeyMenu } from './remote-ssh-keys.js';
import { captureSshLink, clearSsh, dropSshLink, forgetSshSecrets, runSshConnect, sshDirty, sshLinkTaken, sshManualNode, sshPrimaryLabel, sshStateKey, sshStateLine, sshStepNodes, sshViewKey, sshWanted, watchSshState, type SshConnectContext } from './remote-ssh-connect.js';
import { app } from './state.js';
import { webConnectionCard } from './web-connection.js';
import { formatRelativeTime, messageOf, node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t, diagnosisResultText, diagnosisStageText } from '../shared/i18n/remote.js';
import { REFUSAL_CODES, screenCodeOf, wireLocal } from '../shared/i18n/wire.js';

let status: RemoteStatus | null = null;
let busy = false;
let suggestion: RemoteHostResult['suggest'] | null = null;
const remoteWindow = () => window.lair.remote.mode === 'remote';
/** In desktop windows remote-switcher.ts owns the header computer pill. The web workspace lacks switchTarget. */
const desktopPill = () => typeof window.lair.switchTarget === 'function';
/** Web UI. Registered host lists, switching and returning are desktop client window actions unavailable on the web. */
const webClient = () => window.lair.appInfo.version === 'web';
const webNoCodec = () => t('remote.webNoCodec');
const webNoScreenCodec = () => webClient() && typeof VideoDecoder === 'undefined';
const mac = () => window.lair.platform === 'darwin';

function el<T extends HTMLElement = HTMLElement>(id: string): T | null { return document.getElementById(id) as T | null; }
const plain = (reason: unknown) => messageOf(reason).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// ---------------------------------------------------------------------------
// Redraw units
// ---------------------------------------------------------------------------

/** Current render key per section. Deferred sections retain their old key for redraw on the next call. */
const painted = new Map<string, string>();
/** Suspend all section redraws during pointer presses until release or cancellation and during Space presses on buttons or switches until keyup. */
let pressing: 'pointer' | Element | null = null;
let pressTurn = 0;
let behind = false;
/** Preserve user-expanded details across renders. */
const detailsOpen = new Map<string, boolean>();
/** Control awaiting focus restoration because it was disabled during work. Restore on redraw after enabling. */
let pendingFocus: { unit: string; mark: FocusMark } | null = null;

type FocusMark = { id: string } | { role: string } | { summary: string };

/** While an input, text area or selector has focus for editing or selection, leave its group untouched. */
const typingField = (element: Element | null): boolean => element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
  || (element instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit'].includes(element.type));

function focusMark(element: HTMLElement): FocusMark | null {
  if (element.id) return { id: element.id };
  if (element.dataset.role) return { role: element.dataset.role };
  if (element.tagName === 'SUMMARY' && element.parentElement?.id) return { summary: element.parentElement.id };
  return null;
}

function findMark(container: HTMLElement, mark: FocusMark): HTMLElement | null {
  if ('id' in mark) return container.querySelector<HTMLElement>(`#${CSS.escape(mark.id)}`);
  if ('role' in mark) return container.querySelector<HTMLElement>(`[data-role="${CSS.escape(mark.role)}"]`);
  return container.querySelector<HTMLElement>(`#${CSS.escape(mark.summary)} > summary`);
}

/**
 * Redraw one group only when its key changes. Defer during presses until release and during input or selector focus until blur.
 * Restore button, switch or details focus by id or data-role after redraw. Wait if work temporarily disables the control.
 */
function paint(unit: string, container: HTMLElement | null, key: string, build: () => Node[], force = false): void {
  if (!container) return;
  if (!force && painted.get(unit) === key) return;
  if (pressing) { behind = true; if (force) painted.delete(unit); return; }
  const focused = document.activeElement instanceof HTMLElement && container.contains(document.activeElement) ? document.activeElement : null;
  if (focused && typingField(focused) && !focused.dataset.settled) { if (force) painted.delete(unit); return; }
  for (const details of Array.from(container.querySelectorAll<HTMLDetailsElement>('details[id]'))) detailsOpen.set(details.id, details.open);
  const idle = !document.activeElement || document.activeElement === document.body;
  const mark = focused ? focusMark(focused) : pendingFocus?.unit === unit && idle ? pendingFocus.mark : null;
  if (pendingFocus?.unit === unit) pendingFocus = null;
  painted.set(unit, key);
  container.replaceChildren(...build());
  for (const details of Array.from(container.querySelectorAll<HTMLDetailsElement>('details[id]'))) {
    const open = detailsOpen.get(details.id);
    if (open !== undefined) details.open = open;
  }
  if (!mark) return;
  const target = findMark(container, mark);
  if (target && !(target as HTMLButtonElement).disabled) target.focus({ preventScroll: true });
  else pendingFocus = { unit, mark };
}

function press(what: 'pointer' | Element): void { pressing = what; pressTurn++; }

/** Catch up on deferred redraws after release and its click, which occurs in the same turn. */
function release(): void {
  if (!pressing) return;
  const turn = pressTurn;
  setTimeout(() => {
    if (turn !== pressTurn) return;
    pressing = null;
    if (behind) { behind = false; renderRemoteSettings(); }
  }, 0);
}

/**
 * Watch presses and Space in settings. Catch up on edits deferred for input focus on blur.
 * The connection group (registered hosts and new host) moves to the startup connection screen. Attach the same handling
 * to the group for either location, deferring to settings handlers while nested there.
 */
function wirePressGuard(): void {
  const panel = el('settings-panel');
  const bundle = el('remote-connect-body');
  for (const root of [panel, bundle]) {
    if (!root) continue;
    const skip = () => root === bundle && Boolean(panel?.contains(root));
    root.addEventListener('pointerdown', () => { if (!skip()) press('pointer'); }, true);
    root.addEventListener('keydown', event => {
      if (skip() || event.key !== ' ' || event.repeat || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && (target instanceof HTMLButtonElement || target.matches('input[type="checkbox"], summary, [role="button"], [role="switch"]'))) press(target);
    }, true);
    root.addEventListener('focusout', event => {
      if (skip()) return;
      if (pressing instanceof Element && event.target === pressing) release();
      if (typingField(event.target as Element | null)) setTimeout(() => renderRemoteSettings(), 0);
    }, true);
  }
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { if (pressing === 'pointer') release(); }, true);
  // Clear missed releases such as scrollbar presses on movement with all buttons up.
  window.addEventListener('pointermove', event => { if (pressing === 'pointer' && event.buttons === 0) release(); }, true);
  window.addEventListener('keyup', event => { if (event.key === ' ' && pressing instanceof Element) release(); }, true);
  window.addEventListener('blur', release);
}

// ---------------------------------------------------------------------------
// Shared components
// ---------------------------------------------------------------------------

type Tone = 'ok' | 'warn' | 'bad' | 'muted' | 'info';

function badge(text: string, tone: Tone): HTMLElement {
  const element = node('span', `rs-badge is-${tone}`);
  // Show full text in a tooltip when narrow sections truncate it.
  const label = node('span', 'rs-badge-text', text);
  label.title = text;
  element.append(node('span', 'rs-badge-dot'), label);
  return element;
}

function button(label: string, onClick: () => void, options: { danger?: boolean; primary?: boolean; disabled?: boolean; role?: string } = {}): HTMLButtonElement {
  const element = node('button', `btn ${options.danger ? 'btn-danger' : options.primary ? 'btn-primary' : 'btn-ghost'} lair-engine-recheck`, label);
  element.type = 'button';
  element.disabled = busy || Boolean(options.disabled);
  if (options.role) element.dataset.role = options.role;
  element.addEventListener('click', onClick);
  return element;
}

function input(id: string, value: string, placeholder: string): HTMLInputElement {
  const element = node('input', 'lair-input lair-remote-input');
  element.id = id;
  element.value = value;
  element.placeholder = placeholder;
  element.setAttribute('aria-label', placeholder);
  element.disabled = busy;
  element.spellcheck = false;
  return element;
}

/** Toggle with an id for focus restoration after redraw. */
function switchInput(id: string, label: string, checked: boolean, disabled: boolean, change: (value: boolean, box: HTMLInputElement) => void): HTMLLabelElement {
  const box = node('input');
  box.type = 'checkbox';
  box.id = id;
  box.checked = checked;
  box.disabled = busy || disabled;
  box.setAttribute('aria-label', label);
  box.addEventListener('change', () => change(box.checked, box));
  const wrap = node('label', 'toggle');
  wrap.append(box, node('span', 'toggle-slider'));
  return wrap;
}

function details(id: string, summary: string, lines: Node[], open = false): HTMLDetailsElement {
  const element = node('details', 'sv-more');
  element.id = id;
  element.open = open;
  const body = node('div', 'sv-more-body');
  body.append(...lines);
  element.append(node('summary', '', summary), body);
  return element;
}

function fold(id: string, title: string, rows: Node[]): HTMLDetailsElement {
  const element = node('details', 'cv-fold');
  element.id = id;
  const summary = node('summary', 'sp-row');
  summary.append(cvLabel(title, []), node('span', 'cv-chev'));
  const body = node('div', 'cv-fold-body');
  body.append(...rows);
  element.append(summary, body);
  return element;
}

function foldSection(content: HTMLDetailsElement): HTMLElement {
  const section = node('section', 'cv-section');
  section.append(cvCard(content));
  return section;
}

function line(text: string, name = ''): HTMLElement {
  const element = node('div', 'sp-row');
  element.append(cvLabel(name, [descText(text)]));
  return element;
}

function emptyRow(): HTMLElement {
  const element = node('div', 'sp-row');
  element.append(node('span', 'cv-empty', t('remote.empty')));
  return element;
}

/** Device and host list row with icon box, title, helper text and side control. */
function item(iconName: string, iconLabel: string, title: string, sub: string, ...side: HTMLElement[]): HTMLElement {
  const element = node('div', 'rs-item');
  const mark = node('span', 'rs-item-icon');
  mark.innerHTML = icon(iconName, 16);
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', iconLabel);
  const text = node('div', 'rs-item-text');
  text.append(node('span', 'rs-item-title', title), node('span', 'sp-desc lair-wrap', sub));
  element.append(mark, text);
  if (side.length) { const actions = node('div', 'rs-item-side'); actions.append(...side); element.append(actions); }
  return element;
}

const clock = (at: string) => new Date(at).toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });
/** Route display text shared by the connection pill popover and connected host card. Only web hosts provide proxy and direct. */
const tunnelLabels = (): Record<string, string> => ({ tailscale: t('remote.tailscale'), cloudflare: t('remote.cloudflare'), proxy: t('remote.tunnel.proxy'), direct: t('remote.tunnel.direct') });
/** Route label shared by the popover and connected host card. If an older host omits the route, label external addresses generically and leave other unknowns blank. */
function tunnelLabel(tunnel: unknown, address: string): string {
  const value = typeof tunnel === 'string' ? tunnel : '';
  const origin = guestChannelOrigin(address);
  if (origin !== null && isSshTunnelOrigin(origin)) return t('remote.tunnel.ssh');
  const labels = tunnelLabels();
  if (Object.prototype.hasOwnProperty.call(labels, value)) return labels[value];
  return !value && tunnelOfAddress(address) === 'cloudflare' ? t('remote.tunnel.external') : '';
}
const tunnelText = (value: DeviceView['lastTunnel']) => value === 'tailscale' ? t('remote.tailscale') : value === 'cloudflare' ? t('remote.cloudflare') : t('remote.tunnel.unknown');

async function run(action: RemoteHostAction, done?: string): Promise<RemoteHostResult | null> {
  if (busy) return null;
  busy = true; renderRemoteSettings(true);
  try {
    const result = await window.lair.remote.host(action);
    status = result.status;
    // Report port listener failure on enable instead of announcing success.
    const notice = action.kind === 'enable' ? remoteEnableNotice(result.status) : null;
    if (done) toast(notice ?? done, 3500);
    return result;
  } catch (reason) {
    toast(t('remote.toast.error', { reason: plain(reason) }), 6000);
    return null;
  } finally { busy = false; renderRemoteSettings(true); }
}

// ---------------------------------------------------------------------------
// Overview of using this computer from another device
// ---------------------------------------------------------------------------

/** Keep transient states and failures visible next to the remote access switch. */
function doorStatus(value: RemoteStatus): string {
  const problem = remoteProblemText(value);
  if (value.blocked || value.state === 'blocked') return problem || t('remote.door.blockedLine');
  if (value.state === 'starting') return t('remote.door.startingLine');
  if (value.state === 'failed') return problem || t('remote.door.failedLine');
  return [problem, ...remoteListenFailures(value)].filter(Boolean).join('\n');
}

let heroRefocus = false;
/** Keep the status card structure fixed. Update switch values in place to preserve focus. */
function renderHero(value: RemoteStatus): void {
  const toggle = el<HTMLInputElement>('remote-toggle');
  if (!toggle) return;
  const disable = busy || value.state === 'starting' || (value.controlLocked && value.state === 'off');
  // Disabling the switch during work drops focus. Restore it on enable only if nothing else has focus.
  if (disable && document.activeElement === toggle) heroRefocus = true;
  toggle.checked = value.state !== 'off';
  toggle.disabled = disable;
  if (!disable && heroRefocus) {
    heroRefocus = false;
    if (!document.activeElement || document.activeElement === document.body) toggle.focus({ preventScroll: true });
  }
  const state = el('remote-state');
  const description = [t('remote.door.ownOnly'), doorStatus(value)].filter(Boolean).join('\n');
  if (state && state.textContent !== description) state.textContent = description;
}

/** Lock banner below the group heading while the remote screen is locked. Skip identical text and visibility and defer until release during presses. */
function renderLockNote(value: RemoteStatus): void {
  const note = el('remote-lock');
  if (!note) return;
  const text = t('remote.lockNote');
  const hidden = !value.controlLocked;
  if (note.textContent === text && note.hidden === hidden) return;
  if (pressing) { behind = true; return; }
  if (note.textContent !== text) note.textContent = text;
  if (note.hidden !== hidden) note.hidden = hidden;
}

// Connection readiness check

let check: RemoteCheck | null = null;
let checking = false;
let checkNote = '';

const sameBasis = (basis: RemoteCheck['basis'], settings: RemoteStatus['settings']) => basis.addresses.join(' ') === settings.addresses.join(' ')
  && basis.tailscale.enabled === settings.tailscale.enabled && basis.tailscale.port === settings.tailscale.port
  && basis.cloudflare.enabled === settings.cloudflare.enabled && basis.cloudflare.port === settings.cloudflare.port
  // Compare the Tailscale shared port (servePort) if included in the check baseline. Skip versions omitting it.
  && ((basis.tailscale as { servePort?: number }).servePort === undefined || (basis.tailscale as { servePort?: number }).servePort === (settings.tailscale.servePort ?? 443));

/** Usable check result. Discard and request another check if address, route or port settings changed afterward. */
function validCheck(): RemoteCheck | null {
  if (check && status && !sameBasis(check.basis, status.settings)) { check = null; checkNote = t('remote.check.settingsChanged'); }
  return check;
}

/** Check addresses from this computer. Keep results only in UI memory without replacing live remote state. Discard if settings change during the check. */
async function runCheck(): Promise<void> {
  if (checking) return;
  checking = true; checkNote = ''; renderRemoteSettings();
  try {
    const result = await window.lair.remote.host({ kind: 'check' });
    const next = result.check ?? null;
    if (next && status && sameBasis(next.basis, status.settings)) { check = next; checkNote = ''; }
    else { check = null; checkNote = t('remote.check.settingsChangedDuring'); }
  } catch (reason) { check = null; checkNote = t('remote.check.failed', { reason: plain(reason) }); }
  finally { checking = false; renderRemoteSettings(); }
}

function checkRow(kind: string, title: string, desc: string, state: HTMLElement, time = ''): HTMLElement {
  const element = cvRow(`row-remote-check-${kind}`, title, desc ? [descText(desc)] : [], state);
  element.dataset.check = kind;
  if (time) state.title = time;
  return element;
}

function listeningText(value: RemoteStatus): string {
  const tailscaleFail = remoteListenText(value, 'tailscale');
  const cloudflareFail = remoteListenText(value, 'cloudflare');
  const lines = [
    value.settings.tailscale.enabled ? `${t('remote.tailscale')} 127.0.0.1:${value.settings.tailscale.port}${tailscaleFail ? ` · ${tailscaleFail}` : ''}` : '',
    value.settings.cloudflare.enabled ? `${t('remote.cloudflare')} 127.0.0.1:${value.settings.cloudflare.port}${cloudflareFail ? ` · ${cloudflareFail}` : ''}` : '',
  ].filter(Boolean);
  return lines.join('\n') || t('remote.check.noTunnel');
}

function doorCheckRow(value: RemoteStatus): HTMLElement {
  const title = t('remote.check.doorTitle');
  const problem = remoteProblemText(value);
  if (value.blocked || value.state === 'blocked') return checkRow('door', title, t('remote.check.blockedDesc', { detail: remoteBlockedText(value) }).trim(), badge(t('remote.door.problemBadge'), 'bad'));
  if (value.state === 'starting') return checkRow('door', title, '', badge(t('remote.door.startingBadge'), 'info'));
  if (value.state === 'failed') return checkRow('door', title, problem ?? t('remote.door.failedLine'), badge(t('remote.door.problemBadge'), 'bad'));
  if (value.state === 'off') return checkRow('door', title, problem ?? '', badge(t('remote.door.offBadge'), 'muted'));
  if (problem) return checkRow('door', title, problem, badge(t('remote.door.problemBadge'), 'warn'));
  if (remoteListenFailures(value).length) return checkRow('door', title, t('remote.check.listenFailed', { list: listeningText(value) }), badge(t('remote.door.problemBadge'), 'warn'));
  return checkRow('door', title, '', badge(t('remote.check.on'), 'ok'));
}

function routeCheckRow(current: RemoteCheck | null): HTMLElement {
  const title = t('remote.check.routeTitle');
  if (checking) return checkRow('route', title, '', badge(t('remote.check.running'), 'info'));
  if (!current) return checkRow('route', title, checkNote, badge(t('remote.check.notYet'), 'muted'));
  const route = current.route;
  const [label, tone]: [string, Tone] = route.result === 'match' ? [t('remote.check.routeMatch'), 'ok'] : route.result === 'mismatch' ? [t('remote.check.routeMismatch'), 'bad'] : route.result === 'unknown' ? [t('remote.check.unknown'), 'warn'] : [t('remote.check.na'), 'muted'];
  return checkRow('route', title, tone === 'bad' || tone === 'warn' ? route.detail : '', badge(label, tone), clock(current.at));
}

function reachCheckRow(current: RemoteCheck | null): HTMLElement {
  const title = t('remote.check.reachTitle');
  if (checking) return checkRow('reach', title, '', badge(t('remote.check.running'), 'info'));
  if (!current) return checkRow('reach', title, '', badge(t('remote.check.notYet'), 'muted'));
  const reach = current.reach;
  const [label, tone]: [string, Tone] = reach.result === 'lair' ? [t('remote.check.reachLair'), 'ok'] : reach.result === 'guarded' ? [t('remote.check.reachGuarded'), 'warn']
    : reach.result === 'other' ? [t('remote.check.reachOther'), 'bad'] : [t('remote.check.reachNone'), 'bad'];
  const desc = reach.result === 'lair'
    ? reach.items.filter(item => item.result !== 'lair').map(item => `${item.address} · ${wireLocal(item.detailI18n, item.detail)}`).join('\n')
    : wireLocal(reach.detailI18n, reach.detail);
  return checkRow('reach', title, desc, badge(label, tone), clock(current.at));
}

function accessCheckRow(value: RemoteStatus): HTMLElement {
  const title = t('remote.check.accessTitle');
  if (value.state === 'off') return checkRow('access', title, '', badge(t('remote.check.notRead'), 'muted'));
  if (value.blocked || value.state === 'blocked') return checkRow('access', title, t('remote.check.accessBlocked'), badge(t('remote.check.notRead'), 'muted'));
  const last = value.lastAccess;
  if (!last) return checkRow('access', title, '', badge(t('remote.check.none'), 'muted'));
  return checkRow('access', title, '',
    badge(`${last.name} · ${formatRelativeTime(last.at)}`, 'ok'));
}

/** Also show address results as connection diagnostic stages. Omit protocol version and backend checks unavailable locally. Reuse engine and account settings data. */
function stageSteps(value: RemoteStatus, current: RemoteCheck): DiagnosisStep[] {
  const at = current.at;
  const engines = Object.entries(app.snapshot?.engines ?? {}).filter(([id]) => isEngineOn(id, app.snapshot?.engineEnabled)).map(([, engine]) => engine); // Exclude disabled engines.
  const ready = engines.filter(engine => engine.state === 'ready').length;
  const last = value.lastAccess;
  return fillDiagnosis([
    ...(current.reach.items.length ? reachDiagnosis(legacyReachCert(current.reach), at) : [{ stage: 'address' as const, result: 'unknown' as const, detail: t('remote.check.noAddress'), at }]),
    last ? { stage: 'register', result: 'ok', detail: t('remote.check.lastAccess', { name: last.name, time: clock(last.at) }), at: last.at }
      : { stage: 'register', result: 'unknown', detail: t('remote.check.noAccess') },
    engines.length ? { stage: 'engines', result: ready ? 'ok' : 'fail', detail: t('remote.check.enginesReady', { ready, total: engines.length }), at } : { stage: 'engines', result: 'unknown', detail: t('remote.check.enginesUnknown') },
  ]);
}

function checkBody(value: RemoteStatus, current: RemoteCheck | null): Node[] {
  const rows = [doorCheckRow(value), routeCheckRow(current), reachCheckRow(current), accessCheckRow(value)];
  if (current && !checking) {
    for (const step of stageSteps(value, current).filter(step => step.result === 'fail')) {
      rows.push(checkRow(step.stage, diagnosisStageText(step.stage), wireLocal(step.detailI18n, step.detail), badge(diagnosisResultText(step.result), 'bad')));
    }
  }
  rows.push(cvRow('row-remote-check-addresses', t('remote.check.address'), [descText(t('remote.check.foot'))],
    button(checking ? t('remote.check.runningDots') : t('remote.check.run'), () => { void runCheck(); }, { role: 'check-run', disabled: checking })));
  return rows;
}

// Next steps

interface NextItem { tone: Tone; title: string; desc: string; action: string; role: string; danger?: boolean; run: () => void }

function newRegistry(): void {
  void confirmDialog({ title: t('remote.next.registryConfirm'), body: t('remote.next.registryBody'), confirmLabel: t('remote.next.registryCreate'), danger: true })
    .then(ok => { if (ok) void run({ kind: 'host', request: { op: 'new-registry' } }, t('remote.next.registryDone')); });
}

function nextItems(value: RemoteStatus, current: RemoteCheck | null): NextItem[] {
  const items: NextItem[] = [];
  const on = value.state === 'on';
  if (value.blocked) {
    items.push({ tone: 'bad', title: t('remote.next.registryTitle'), desc: t('remote.next.registryDesc', { detail: remoteBlockedText(value) }),
      action: t('remote.next.registryAction'), role: 'next-registry', danger: true, run: newRegistry });
  }
  if (on && !value.settings.addresses.length && !sshHttpMode(value.settings)) {
    items.push({ tone: 'warn', title: t('remote.next.noAddressTitle'), desc: t('remote.next.noAddressDesc'),
      action: t('remote.next.openRoute'), role: 'next-address', run: () => revealSetting({ page: 'remote', row: 'row-remote-address' }) });
  }
  if (current?.route.result === 'mismatch') {
    items.push({ tone: 'warn', title: t('remote.next.mismatchTitle'), desc: current.route.detail,
      action: t('remote.next.openRoute'), role: 'next-route', run: openTailscaleGuide });
  }
  if (mac() && value.settings.screen.enabled && (value.screen.screenPermission !== 'granted' || !value.screen.inputPermission)) {
    items.push({ tone: 'warn', title: t('remote.next.screenTitle'), desc: t('remote.next.screenDesc'),
      action: t('remote.next.screenAction'), role: 'next-screen', run: () => revealSetting({ page: 'remote-screen', row: 'row-remote-screen-permission' }) });
  }
  if (on && !value.blocked && !value.devices.some(device => !device.revokedAt)) {
    items.push({ tone: 'info', title: t('remote.next.noDeviceTitle'), desc: t('remote.next.noDeviceDesc'),
      action: t('remote.next.pairAction'), role: 'next-pair', run: () => revealSetting({ page: 'remote', row: 'row-remote-pair' }) });
  }
  return items.slice(0, 3);
}

function nextItem(entry: NextItem): HTMLElement {
  const element = node('div', `rs-next-item is-${entry.tone}`);
  const mark = node('span', 'rs-next-icon');
  mark.innerHTML = icon(entry.tone === 'info' ? 'info' : 'warning', 16);
  const text = node('div', 'sp-label', entry.title);
  text.append(node('span', 'sp-desc lair-wrap', entry.desc));
  element.append(mark, text, button(entry.action, entry.run, { role: entry.role, danger: entry.danger }));
  return element;
}

/** Overview details include listening ports and results, PC ID and per-address check results. */
function overviewMore(value: RemoteStatus, current: RemoteCheck | null): Node[] {
  const parts: Node[] = [line(listeningText(value), t('remote.more.listening')), line(t('remote.more.pcNumberDesc', { id: shortHostId(value.settings.hostId) }), t('remote.more.pcNumber'))];
  if (current) {
    for (const entry of current.route.items) parts.push(line(t('remote.more.routeLine', { address: entry.address, result: entry.result === 'match' ? t('remote.check.routeMatch') : entry.result === 'mismatch' ? t('remote.check.routeMismatch') : t('remote.check.unknown'), detail: entry.detail }), t('remote.more.route')));
    for (const entry of current.reach.items) parts.push(line(`${entry.address} · ${wireLocal(entry.detailI18n, entry.detail)}`, t('remote.more.reply')));
    const stages = stageSteps(value, current).filter(step => step.result !== 'skip')
      .map(step => `${diagnosisStageText(step.stage)} · ${diagnosisResultText(step.result)}${step.detail ? ` · ${wireLocal(step.detailI18n, step.detail)}` : ''}`);
    parts.push(line(t('remote.more.caveat')), line([...stages, t('remote.check.stagesNote')].join('\n'), t('remote.check.stages')));
  } else parts.push(line(t('remote.more.addressHint'), t('remote.more.address')));
  return parts;
}

// ---------------------------------------------------------------------------
// Pair a new device
// ---------------------------------------------------------------------------

/**
 * Registration link QR uses error correction M and a four-module white border for phone scanning. Percent encoding makes the link ASCII.
 * Return null if too many or long addresses exceed one QR code (2331 bytes at level M).
 */
function pairingQr(link: string, target = 176): HTMLCanvasElement | null {
  const qr = qrcode(0, 'M');
  qr.addData(link, 'Byte');
  try { qr.make(); } catch { return null; }
  const count = qr.getModuleCount();
  // Aim for 176 px to fit beside the code in narrow settings. Keep modules at least 3 px for phone scanning.
  const cell = Math.max(3, Math.floor(target / (count + 8)));
  const size = (count + 8) * cell;
  const scale = Math.max(1, Math.round(window.devicePixelRatio || 1));
  const canvas = document.createElement('canvas');
  canvas.className = 'lair-remote-qr';
  canvas.width = size * scale;
  canvas.height = size * scale;
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', t('remote.pair.qrLabel'));
  const context = canvas.getContext('2d');
  if (!context) return canvas;
  context.scale(scale, scale);
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, size, size);
  context.fillStyle = '#000000';
  for (let y = 0; y < count; y++) for (let x = 0; x < count; x++) if (qr.isDark(y, x)) context.fillRect((x + 4) * cell, (y + 4) * cell, cell, cell);
  return canvas;
}

/** Refresh remaining pairing time every ten seconds while settings are open and immediately whenever the pairing screen appears. */
let pairClock: number | null = null;
function leftText(expiresAt: string): string {
  const ms = Date.parse(expiresAt) - Date.now();
  if (ms <= 0) return t('remote.pair.expiresSoon');
  const minutes = Math.ceil(ms / 60_000);
  return minutes <= 1 ? t('remote.pair.expiresWithin') : t('remote.pair.minutesLeft', { n: minutes });
}
function tickPairClock(): void {
  const hidden = el('settings-panel')?.classList.contains('hidden') ?? false;
  const items = document.querySelectorAll<HTMLElement>('[data-pair-expires]');
  // Stop when settings close or the code area disappears. ensurePairClock restarts on reopen.
  if (hidden || !items.length) { if (pairClock !== null) { window.clearInterval(pairClock); pairClock = null; } return; }
  for (const entry of Array.from(items)) entry.textContent = leftText(entry.dataset.pairExpires ?? '');
}
function ensurePairClock(): void {
  tickPairClock();
  const visible = !(el('settings-panel')?.classList.contains('hidden') ?? false);
  if (pairClock === null && visible && document.querySelector('[data-pair-expires]')) pairClock = window.setInterval(tickPairClock, 10_000);
}

// down follows saved value.settings.addresses order with warnings for unusable addresses and null otherwise.
interface PairView { addresses: string[]; note: string | null; down: (string | null)[] }
// missing explains absent web URLs. door means remote access off or paused, none means no web origin and unreachable means no usable route to an existing origin.
interface WebView { origins: string[]; note: string | null; missing: 'door' | 'none' | 'unreachable' | null }

// Join relevant route port errors with ' · ' or use an empty string if none.
function reachReason(value: RemoteStatus, tunnels: readonly ('tailscale' | 'cloudflare')[]): string {
  return remoteListenFailures(value, tunnels).join(' · ');
}

// Compute usable addresses and pairing guidance once per status update for both fingerprinting and rendering.
function pairView(value: RemoteStatus): PairView {
  const failed = listenFailed(value.listening);
  const addresses = reachableAddresses(value.settings, failed);
  // Distinguish disabled routes from port failures per address. Missing failure text does not imply a disabled route.
  const down = value.settings.addresses.map(address => {
    const tunnel = tunnelOfAddress(address);
    if (tunnel === null) return null;
    if (!value.settings[tunnel].enabled) return t('remote.computer.downOff');
    if (failed[tunnel]) return t('remote.computer.downFailed', { reason: remoteListenFailures(value, [tunnel]).join(' · ') });
    return null;
  });
  if (!value.settings.addresses.length) return { addresses, note: null, down };
  const reason = reachReason(value, addressTunnels(value.settings));
  // SSH tunnel mode excludes external HTTPS addresses from links, potentially leaving enabled routes without addresses. Show tunnel guidance in that case.
  if (!addresses.length && !reason && sshHttpMode(value.settings)) return { addresses, note: t('remote.reach.ssh', { port: value.settings.cloudflare.port }), down };
  if (!addresses.length) return { addresses, note: reason ? t('remote.reach.failed', { reason }) : t('remote.reach.off'), down };
  return { addresses, note: reason ? t('remote.reach.partial', { reason }) : null, down };
}

// Web address card origins and guidance. Omit both card and guidance without web origins.
function webView(value: RemoteStatus): WebView {
  const webOrigins = value.webOrigins ?? [];
  if (value.state !== 'on' || value.blocked) return { origins: [], note: null, missing: 'door' };
  if (!webOrigins.length) return { origins: [], note: null, missing: 'none' };
  const origins = reachableWebOrigins(value.settings, listenFailed(value.listening), webOrigins);
  const reason = reachReason(value, webOriginTunnels(value.settings, webOrigins));
  if (!origins.length) return { origins, note: reason ? t('remote.reach.failed', { reason }) : t('remote.reach.off'), missing: 'unreachable' };
  return { origins, note: reason ? t('remote.reach.partial', { reason }) : null, missing: null };
}

/**
 * Pairing area with phone QR on the left, large five-character code groups, address, PC ID and time remaining on the right, then copy link and new code below.
 * Dim expired codes and those locked by failed attempts, keeping only the new code action. Mark code, QR and link copying with data-secret
 * so preload hides them immediately on remote screen lock notification.
 */
function pairingPanel(pairing: NonNullable<RemoteStatus['pairing']>, current: RemoteStatus, view: PairView, big = false): HTMLElement {
  const panel = node('div', pairing.ended ? 'lair-remote-pair is-ended' : 'lair-remote-pair');
  panel.dataset.secret = '';
  const renew = button(t('remote.pair.new'), () => { void run({ kind: 'host', request: { op: 'pairing-code' } }); }, { role: 'pair-renew' });
  if (pairing.ended) {
    const info = node('div', 'lair-remote-pair-info');
    info.append(node('div', 'lair-remote-pair-code', pairing.code),
      node('div', 'sp-desc lair-wrap', pairing.ended === 'locked' ? t('remote.pair.locked') : t('remote.pair.expired')));
    const actions = node('div', 'lair-remote-pair-actions');
    actions.append(renew);
    panel.append(info, actions);
    return panel;
  }
  const addresses = current.settings.addresses;
  const bad = addresses.filter(address => !isChannelOrigin(address));
  const left = node('div', 'lair-remote-pair-qr');
  const linkAddresses = pairing.link ? new URLSearchParams(pairing.link.slice(pairing.link.indexOf('?') + 1)).getAll('u') : [];
  // Detect SSH links by s= without HTTPS u= in the link itself, including links with route fields adjusted by the wizard.
  // SSH QR codes are for computers.
  const sshLink = Boolean(pairing.link) && !linkAddresses.length && /[?&]s=/.test(pairing.link);
  if (sshLink) {
    const qr = pairingQr(pairing.link, big ? 240 : 176);
    if (qr) left.append(qr);
    left.append(node('div', 'sp-desc lair-wrap', t('remote.pair.sshLinkHint')));
  } else if (!addresses.length) {
    left.append(node('div', 'sp-desc lair-wrap', t('remote.pair.noAddressQr')));
  } else if (bad.length) {
    left.append(node('div', 'sp-desc lair-wrap', t('remote.pair.badAddress', { list: bad.join(', ') })));
  } else if (!view.addresses.length) {
    // Without a usable address, show only the reason and skip QR generation.
    left.append(node('div', 'sp-desc lair-wrap share-warn is-warn', view.note ?? ''));
  } else {
    const qr = pairingQr(pairing.link, big ? 240 : 176);
    left.append(qr ?? node('div', 'sp-desc lair-wrap', t('remote.pair.linkTooLong', { n: pairing.link.length })));
  }
  const info = node('div', 'lair-remote-pair-info');
  const remaining = node('span', 'lair-remote-pair-left', leftText(pairing.expiresAt));
  remaining.dataset.pairExpires = pairing.expiresAt;
  const meta = node('div', 'sp-desc');
  meta.append(t('remote.pair.meta', { id: shortHostId(current.settings.hostId) }), remaining);
  // Warn on the first line when some routes fail but a usable address remains.
  if (view.addresses.length && view.note) info.append(node('p', 'sp-desc lair-wrap share-warn is-warn', view.note));
  // Match the primary address to the link's first u= even after reordering so both ends agree. Fall back to current usable addresses when u= is absent.
  const shownAddresses = linkAddresses.length ? linkAddresses : view.addresses;
  if (pairing.locator && linkAddresses.some(a => guestTunnelOfAddress(a) === 'tailscale'
    && DISCOVERY_PORTS.includes(Number(new URL(a).port) || DEFAULT_TAILSCALE_SERVE_PORT))) {
    info.append(node('div', 'lair-remote-pair-label', t('remote.near.short')), node('div', 'lair-remote-pair-code', pairing.locator));
  }
  info.append(node('div', 'lair-remote-pair-label', t('remote.pair.codeLabel')), node('div', 'lair-remote-pair-code', pairing.code),
    node('div', 'sp-desc lair-remote-pair-address', `${shownAddresses[0] ?? (sshLink ? t('remote.pair.sshAddress') : t('remote.pair.noAddress'))}${shownAddresses.length > 1 ? t('remote.pair.moreAddresses', { n: shownAddresses.length - 1 }) : ''}`), meta);
  const actions = node('div', 'lair-remote-pair-actions');
  const copy = button(t('remote.pair.copyLink'), () => { void window.lair.copyText(pairing.link).then(() => toast(t('remote.pair.copiedLink'), 4000)); },
    { disabled: !pairing.link || (!sshLink && (!addresses.length || !view.addresses.length)), role: 'pair-copy' });
  actions.append(copy, renew);
  panel.append(left, info, actions);
  requestAnimationFrame(ensurePairClock);
  return panel;
}

/**
 * For pairing code and device list views, show a message and overview enable action when remote access is disabled or paused.
 * Return null when enabled and running.
 */
function doorOffNotice(value: RemoteStatus, what: string): HTMLElement | null {
  if (value.state === 'on' && !value.blocked) return null;
  const blocked = Boolean(value.blocked) || value.state === 'blocked';
  const title = blocked ? t('remote.door.noticeBlocked') : value.state === 'starting' ? t('remote.door.noticeStarting') : t('remote.door.noticeOff');
  const desc = blocked ? t('remote.door.noticeBlockedDesc') : value.state === 'starting' ? t('remote.door.noticeStartingDesc') : t('remote.door.noticeOffDesc', { what });
  const go = button(value.state === 'off' ? t('remote.door.turnOn') : t('remote.door.openOverview'), () => revealSetting({ page: 'remote', row: 'row-remote-door' }), { role: 'go-overview' });
  const element = cvRow('', title, [descText(desc)], go);
  element.classList.add('rs-notice');
  return element;
}

/** v2 group heading (h3) referenced by the section's aria-labelledby. */
function sectionHead(id: string, text: string): HTMLElement {
  const head = node('div', 'cv-section-head');
  const title = node('h3', '', text);
  title.id = id;
  head.append(title);
  return head;
}

function cvLabel(title: string, desc: Node[]): HTMLElement {
  const label = node('div', 'sp-label');
  if (title) label.append(node('span', 'cv-name', title));
  if (desc.length) {
    const text = node('span', 'cv-desc');
    text.append(...desc);
    label.append(text);
  }
  return label;
}

/**
 * Computer row lists requirements per saved address at full width below the description. Tailscale requires only the address on the same account.
 * Other addresses (Cloudflare) need the address and access password. Physical host access is unnecessary. Warn and disable copying for unusable addresses.
 */
function computerRow(value: RemoteStatus, view: PairView): HTMLElement {
  const card = node('div', 'sp-row');
  card.id = 'row-pair-computer';
  card.append(cvLabel(t('remote.computer.title'), [descText(t('remote.computer.desc'))]));
  const list = node('div', 'cv-below rs-addr-list');
  card.append(list);
  const addresses = value.settings.addresses;
  if (!addresses.length) list.append(node('div', 'rs-empty', sshHttpMode(value.settings) ? t('remote.pair.sshLinkHint') : t('remote.computer.noAddress')));
  for (let index = 0; index < addresses.length; index++) {
    const address = addresses[index]!;
    const down = view.down[index] ?? null;
    const tailscale = tunnelOfAddress(address) === 'tailscale';
    const need = tailscale ? t('remote.computer.needTailscale')
      : value.password.set ? t('remote.computer.needPassword')
        : t('remote.computer.needPasswordMissing');
    const copy = button(t('remote.computer.copyAddress'), () => { void window.lair.copyText(address).then(() => toast(t('remote.computer.copiedAddress'), 2500)); }, { role: `copy-addr-${index}`, disabled: down !== null });
    const side = !tailscale && !value.password.set
      ? [copy, button(t('remote.computer.makePassword'), () => revealSetting({ page: 'remote', row: 'row-remote-password' }), { role: 'go-password' })]
      : [copy];
    const line = item('monitor', t('remote.computer.title'), address, need, ...side);
    if (down) line.querySelector('.rs-item-text')?.append(node('span', 'sp-desc lair-wrap share-warn is-warn', down));
    list.append(line);
  }
  return card;
}

/** Phone row shows only guidance when locked, a generate action on the right without a code or a full-width code below when available. */
function phoneRow(value: RemoteStatus, view: PairView): HTMLElement {
  const element = node('div', 'sp-row');
  element.id = 'row-pair-phone';
  element.append(cvLabel(t('remote.phone.title'), [descText(t(value.controlLocked ? 'remote.phone.locked' : 'remote.phone.make'))]));
  if (value.controlLocked) return element;
  if (!value.pairing) {
    const side = node('div', 'cv-side');
    side.append(button(t('remote.phone.makeButton'), () => { void run({ kind: 'host', request: { op: 'pairing-code' } }); }, { primary: true, role: 'pair-make' }));
    element.append(side);
  } else {
    const below = node('div', 'cv-below');
    below.append(pairingPanel(value.pairing, value, view, view.addresses.length > 0));
    element.append(below);
  }
  return element;
}

/**
 * Browser row with web URL, copy and pairing code. Share phone code state and requests but show text alone without QR or countdown to avoid duplication.
 * Without usable addresses show only the reason and a link to connection methods.
 */
function browserRow(value: RemoteStatus, web: WebView): HTMLElement {
  const card = node('div', 'sp-row');
  card.id = 'row-pair-web';
  card.append(cvLabel(t('remote.browser.title'), []));
  const list = node('div', 'cv-below rs-addr-list');
  card.append(list);
  const entry = (title: string, sub: string, ...side: HTMLElement[]) => {
    const element = item('globe', t('remote.browser.title'), title, sub, ...side);
    list.append(element);
    return element;
  };
  if (!web.origins.length) {
    const go = button(t('remote.browser.openRoute'), () => revealSetting({ page: 'remote', row: 'remote-route-pick' }), { role: 'go-route' });
    if (web.missing === 'unreachable') entry(t('remote.browser.unreachableTitle'), web.note ?? '', go);
    else entry(t('remote.browser.noneTitle'), t('remote.browser.noneDesc'), go);
    return card;
  }
  if (web.note) list.append(node('p', 'sp-desc lair-wrap share-warn is-warn', web.note));
  // Provide the code first because web registration hides the code field if opened without a valid code.
  const make = () => { void run({ kind: 'host', request: { op: 'pairing-code' } }); };
  const pairing = value.pairing;
  if (value.controlLocked) entry(t('remote.browser.step1'), t('remote.phone.locked'));
  else if (!pairing) entry(t('remote.browser.step1'), '', button(t('remote.phone.makeButton'), make, { role: 'pair-make-web' }));
  else if (pairing.ended) entry(t('remote.browser.step1'), pairing.ended === 'locked' ? t('remote.pair.locked') : t('remote.pair.expired'), button(t('remote.pair.new'), make, { role: 'pair-renew-web' }));
  else entry(t('remote.browser.step1'), pairing.code).querySelector('.rs-item-text > .sp-desc')?.setAttribute('data-secret', '');
  web.origins.forEach((origin, index) => {
    const url = webOpenUrl(origin);
    const copy = button(t('remote.web.copyAddress'), () => { void window.lair.copyText(url).then(() => toast(t('remote.web.copiedAddress'), 2500)); }, { role: `copy-pair-web-${origin}` });
    const address = entry(index === 0 ? t('remote.browser.step2') : '', url, copy);
    if (isSshTunnelOrigin(origin)) address.querySelector('.rs-item-text')?.append(node('span', 'sp-desc lair-wrap', t('remote.browser.sshFirst')));
  });
  entry(t('remote.browser.step3'), t('remote.browser.reload'));
  return card;
}

function deviceNotice(): HTMLElement {
  return node('p', 'sp-desc lair-wrap', startText('start.board.deviceNotice'));
}

function pairBody(value: RemoteStatus, view: PairView, web: WebView): Node[] {
  const card = cvCard();
  card.id = 'remote-pair-card';
  const off = value.state === 'off' && !value.blocked
    ? cvRow('row-remote-pair-enable', t('remote.pair.enableHint'), [],
      button(t('remote.pair.enable'), () => { void intentDeps.turnOn(); }, { role: 'pair-enable', disabled: value.controlLocked }))
    : doorOffNotice(value, t('remote.pair.whatPair'));
  if (off) card.append(off);
  else if (value.pairing && view.addresses.length) card.append(phoneRow(value, view), computerRow(value, view), browserRow(value, web));
  else card.append(computerRow(value, view), phoneRow(value, view), browserRow(value, web));
  card.append(fold('more-remote-pair', t('remote.pair.where'), [
    line(shellText(webClient() ? 'shell.moreRemotePair.moreLineWeb' : 'shell.moreRemotePair.moreLine'), shellText('shell.moreRemotePair.moreName')),
    line(shellText('shell.moreRemotePair.moreLine2'), shellText('shell.moreRemotePair.moreName2')),
  ]));
  return [card];
}

// ---------------------------------------------------------------------------
// Connected incoming devices. Removed devices must register again with a new code.
// ---------------------------------------------------------------------------

function viaText(device: DeviceView): string {
  if (device.admission === 'approved') return t('remote.via.approved');
  if (device.admission === 'tailscale') return t('remote.via.tailscale');
  return device.via === 'code' ? t('remote.via.code') : device.via === 'password' ? t('remote.via.password') : t('remote.via.recovery');
}

/** Month, day and 24-hour time for web device expiry. */
function monthDayTime(at: string): string {
  const date = new Date(at);
  return t('remote.dev.monthDay', { month: date.getMonth() + 1, day: date.getDate(), time: date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hour12: false }) });
}

const isWebDevice = (device: Pick<DeviceView, 'webCredential'>): boolean => Boolean(device.webCredential);

/** Web devices expire after 12 hours on public computers or 30 days for remembered browsers. Leave blank for other devices. */
function webExpiryText(device: Pick<DeviceView, 'webCredential'>): string {
  const credential = device.webCredential;
  if (!credential) return '';
  return t(credential.mode === 'public' ? 'remote.dev.expiresPublic' : 'remote.dev.expires', { at: monthDayTime(credential.expiresAt) });
}

/** Display process.platform as the operating system name. Preserve unknown and empty values. */
function osDisplayName(platform: string): string {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return platform;
}

/** Use the browser name in web device subtitles and keep existing type text for other devices. */
function deviceKindLine(device: Pick<DeviceView, 'kind' | 'os' | 'webCredential'>): string {
  if (isWebDevice(device)) return t('remote.dev.webKind', { browser: webBrowserName(device.os) || t('remote.dev.browserUnknown') });
  return t('remote.dev.osKind', { kind: device.kind === 'desktop' ? t('remote.kind.desktop') : t('remote.kind.phone'), os: device.os });
}

/** Retain a name that failed to save for the next rename of that device because the dialog closes before saving. */
const failedRenames = new Map<string, string>();

/** apply reports save success. Prefill the next dialog with the entered name on failure. */
function renameDevice(device: Pick<DeviceView, 'deviceId' | 'name'>, apply: (name: string) => Promise<boolean>): void {
  void promptModal({ title: t('remote.dev.renameTitle'), value: failedRenames.get(device.deviceId) ?? device.name, maxLength: 80, validate: value => value.trim() ? '' : t('remote.dev.nameRequired') })
    .then(async name => {
      const next = name?.trim();
      if (!next || next === device.name) { failedRenames.delete(device.deviceId); return; }
      if (await apply(next)) failedRenames.delete(device.deviceId); else failedRenames.set(device.deviceId, next);
    });
}

/** Device row context menu provider registered at render and discarded with the row. */
const deviceMenus = new WeakMap<Element, () => MenuGroup[]>();
let unregisterDeviceMenu: (() => void) | null = null;

function wireDeviceMenu(): void {
  if (unregisterDeviceMenu) return;
  unregisterDeviceMenu = registerContextMenu({ selector: '.rs-dev-row', longPress: true, build: el => deviceMenus.get(el)?.() ?? null });
  window.addEventListener('pagehide', () => { unregisterDeviceMenu?.(); unregisterDeviceMenu = null; }, { once: true });
}

function deviceItem(device: DeviceView, locked: boolean): HTMLElement {
  const web = isWebDevice(device);
  const kind = web ? t('remote.dev.web') : device.kind === 'desktop' ? t('remote.kind.desktop') : t('remote.kind.phone');
  // Last connection is informational only. Older records may predate version checks, so never use it to determine readiness.
  const seen = device.lastSeenAt ? t('remote.dev.lastSeen', { time: formatRelativeTime(device.lastSeenAt, Date.now(), { inline: true }) }) : t('remote.dev.notSeen');
  const permission = node('select', 'lair-input lair-auto-compact');
  permission.dataset.role = `perm-${device.deviceId}`;
  permission.setAttribute('aria-label', t('remote.dev.permLabel', { name: device.name }));
  for (const [value, label] of [['full', t('remote.dev.permFull')], ['view-only', t('remote.dev.permView')]] as const) {
    const option = node('option', '', label);
    option.value = value;
    permission.append(option);
  }
  permission.value = device.permission;
  permission.disabled = busy || locked;
  permission.addEventListener('change', () => { void savePermission(device.deviceId, permission.value as DeviceView['permission']); });
  const doRevoke = () => {
    void confirmDialog({ title: t('remote.dev.revokeTitle', { name: device.name }), body: t('remote.dev.revokeBody'), confirmLabel: t('remote.dev.revokeConfirm'), danger: true })
      .then(ok => { if (ok) void run({ kind: 'host', request: { op: 'revoke', deviceId: device.deviceId } }, t('remote.dev.revoked', { name: device.name })).then(result => { if (result !== null) failedRenames.delete(device.deviceId); }); });
  };
  const doRename = () => {
    renameDevice(device, name => run({ kind: 'host', request: { op: 'rename', deviceId: device.deviceId, name } }, t('remote.dev.renamed', { name })).then(result => result !== null));
  };
  const revoke = button(t('remote.dev.revoke'), doRevoke, { danger: true, role: `revoke-${device.deviceId}` });
  const rename = button(t('remote.dev.rename'), doRename, { role: `rename-${device.deviceId}` });
  const expiry = webExpiryText(device);
  const entry = node('div', 'sp-row rs-dev-row');
  entry.id = `row-dev-${device.deviceId}`;
  deviceMenus.set(entry, () => {
    const why = busy ? { disabled: t('remote.dev.savingWait') } : {};
    return [[
      { label: t('remote.dev.rename'), ...why, run: doRename },
      { label: t('remote.dev.revoke'), danger: true, ...why, run: doRevoke },
    ]];
  });
  const mark = node('span', 'rs-item-icon');
  mark.innerHTML = icon(device.kind === 'desktop' ? 'monitor' : 'device-mobile-speaker', 16);
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', kind);
  const label = cvLabel(device.name, [node('span', 'sp-desc lair-wrap', `${deviceKindLine(device)} · ${seen}${expiry ? ` · ${expiry}` : ''}`)]);
  if (web) label.querySelector('.cv-name')?.append(badge(t('remote.dev.web'), 'info'));
  const side = node('div', 'cv-side rs-item-side');
  side.append(permission, rename, revoke);
  entry.append(mark, label, side);
  return entry;
}

/**
 * Save connected device permissions through the same handler for selector changes and inline retry.
 * Focus here defers list rendering, so apply disabled state during saving and the confirmed value afterward directly to the selector.
 * Reject selections during a pending save and restore the saved value. Sync actual permissions after completion, including failure.
 * Use inline status for success and failure feedback. Leave status unchanged on failure to restore the saved value.
 */
async function savePermission(deviceId: string, value: DeviceView['permission']): Promise<void> {
  const rowId = `row-dev-${deviceId}`;
  const select = () => document.querySelector<HTMLSelectElement>(`select[data-role="${CSS.escape(`perm-${deviceId}`)}"]`);
  const saved = () => status?.devices.find(device => device.deviceId === deviceId)?.permission;
  const restore = () => { const field = select(); const current = saved(); if (field?.isConnected && current) field.value = current; };
  if (busy) { restore(); toast(t('remote.dev.savingWait'), 3500); return; }
  if (status?.controlLocked) { restore(); const field = select(); if (field) field.disabled = true; toast(t('remote.dev.screenLockedPerm'), 3500); return; }
  if (saved() === undefined || saved() === value) { settleRowSave(rowId); return; }
  busy = true; renderRemoteSettings(true);
  await runRowSave(rowId, async () => {
    const result = await window.lair.remote.host({ kind: 'host', request: { op: 'set-permission', deviceId, permission: value } });
    status = result.status;
  }, () => { busy = false; renderRemoteSettings(true); paintRowSaves(); restore(); }, () => savePermission(deviceId, value),
  { retryClosed: () => status?.controlLocked ? t('remote.dev.screenLockedPerm') : null });
}

function devicesBody(value: RemoteStatus): Node[] {
  // Close menus opened from device rows before redrawing this list.
  const slot = document.getElementById('remote-device-slot');
  if (slot) closeContextMenuIn(slot, '.rs-dev-row');
  const off = doorOffNotice(value, t('remote.dev.showDevices'));
  if (off) {
    const section = node('section', 'cv-section');
    section.append(cvCard(off));
    return [section];
  }
  const locked = value.controlLocked;
  const devices = value.devices.filter(device => !device.revokedAt);
  const section = node('section', 'cv-section');
  section.setAttribute('aria-labelledby', 'cv-h-remote-devices-list');
  const card = node('div', 'sp-card cv-card rs-list');
  card.id = 'remote-devices-card';
  if (devices.length) card.append(...devices.map(device => deviceItem(device, locked)));
  else card.append(emptyRow());
  section.append(sectionHead('cv-h-remote-devices-list', t('remote.dev.title', { n: devices.length })),
    node('p', 'cv-section-desc', locked ? t('remote.dev.titleLocked') : t('remote.dev.titleHint')), ...(devices.length ? [deviceNotice()] : []), card);
  const parts: Node[] = [section];
  const leftover = value.webCleanup?.pending.length ?? 0;
  if (leftover) card.append(node('div', 'rs-empty', t('remote.dev.leftover', { n: leftover })));
  if (!devices.length) return parts;
  const total = devices.length;
  const countText = t('remote.dev.countOwn', { n: devices.length });
  card.append(cvRow('row-remote-revoke-all', t('remote.dev.revokeAll'), [descText(t('remote.dev.revokeAllDesc', { count: countText }))],
    button(t('remote.dev.revokeAll'), () => {
      void confirmDialog({ title: t('remote.dev.revokeAllTitle', { n: total }),
        body: t('remote.dev.revokeAllBody', { count: countText }), confirmLabel: t('remote.dev.revokeAllConfirm'), danger: true })
        .then(ok => { if (ok) void run({ kind: 'host', request: { op: 'revoke-all' } }, t('remote.dev.revokedAll')); });
    }, { danger: true, role: 'revoke-all' })));
  parts.push(foldSection(fold('more-remote-devices', t('remote.dev.moreTitle'),
    devices.map(device => line(t('remote.dev.moreLine', { version: device.appVersion, via: viaText(device), time: formatRelativeTime(device.registeredAt, Date.now(), { inline: true }), tunnel: tunnelText(device.lastTunnel) }), device.name)))));
  return parts;
}


// ---------------------------------------------------------------------------
// Connection routes include Tailscale, this computer's address and device-facing name. Details include ports, commands and Cloudflare.
// ---------------------------------------------------------------------------

/** Restore unsaved host name and address edits across renders and discard on successful save. Contains no secrets. */
const hostDraft: { name?: string; addresses?: string; tsPort?: string; cfPort?: string; servePort?: string } = {};

/**
 * Show a newly generated access password once. Discard on closing settings, leaving connection routes or locking the remote screen.
 * Number generation requests and suppress late responses after discard. The password is already active, so generate another if needed.
 */
let shownPassword = '';
let passwordTicket = 0;
function forgetShownPassword(): void {
  passwordTicket++;
  if (!shownPassword) return;
  shownPassword = '';
  renderRemoteSettings(true);
}

async function makePassword(again: boolean): Promise<void> {
  if (again) {
    const ok = await confirmDialog({ title: t('remote.pw.renewTitle'), body: t('remote.pw.renewBody'), confirmLabel: t('remote.pw.renew') });
    if (!ok) return;
  }
  const ticket = ++passwordTicket;
  const result = await run({ kind: 'password', op: 'new' });
  if (!result?.password || ticket !== passwordTicket) return;
  shownPassword = result.password;
  renderRemoteSettings(true);
}

/** Mark the single-display access password as secret for immediate masking on remote screen lock. Copy through the dedicated main process action. */
function passwordPanel(): HTMLElement {
  const panel = node('div', 'lair-remote-password');
  panel.dataset.secret = '';
  panel.append(node('div', 'lair-remote-pair-label', t('remote.pw.newPassword')), node('div', 'lair-remote-pair-code lair-remote-password-text', shownPassword),
    node('div', 'sp-desc lair-wrap', t(PASSWORD_SHOWN_KEY[status?.settings.cloudflare.via ?? 'cloudflare'])));
  const actions = node('div', 'rs-actions');
  actions.append(button(t('remote.pw.copy'), () => {
    const text = shownPassword;
    void window.lair.remote.host({ kind: 'password-copy', text }).then(() => toast(t('remote.pw.copied'), 4000), reason => toast(t('remote.pw.copyFailed', { reason: plain(reason) }), 5000));
  }, { role: 'password-copy' }), button(t('remote.pw.seen'), () => forgetShownPassword(), { role: 'password-done' }));
  panel.append(actions);
  return panel;
}

/** Access password row with status, generate, regenerate, delete and the newly generated password. */
function passwordRows(value: RemoteStatus): HTMLElement[] {
  const locked = value.controlLocked;
  const pw = value.password;
  const via = value.settings.cloudflare.via ?? 'cloudflare';
  const pending = t('remote.pw.pending');
  const state = pw.set
    ? `${t('remote.pw.setState', { time: pw.setAt ? formatRelativeTime(pw.setAt, Date.now(), { inline: true }) : t('remote.pw.timeUnknown') })}${pw.applied ? '' : ` · ${pending}`}`
    : pw.applied
      ? t(PASSWORD_NONE_KEY[via])
      : t('remote.pw.noneSaved', { pending });
  const side: HTMLElement[] = [button(pw.set ? t('remote.pw.renew') : t('remote.pw.make'), () => { void makePassword(pw.set); }, { primary: !pw.set, disabled: locked, role: 'password-new' })];
  if (pw.set) {
    side.push(button(t('remote.pw.clear'), () => {
      void confirmDialog({ title: t('remote.pw.clearTitle'), body: t(PASSWORD_CLEAR_BODY_KEY[via]), confirmLabel: t('remote.pw.clear'), danger: true })
        .then(ok => {
          if (!ok) return;
          forgetShownPassword();
          // Without application confirmation within five seconds, report that the change was not applied and retain this on the status line as for generation.
          void run({ kind: 'password', op: 'clear' }).then(result => {
            if (!result) return;
            toast(result.status.password.applied ? t('remote.pw.cleared') : t('remote.pw.clearedNotApplied'), 3500);
          });
        });
    }, { danger: true, disabled: locked, role: 'password-clear' }));
  }
  const row = cvRow('row-remote-password', t('remote.pw.title'), [descText(t('remote.pw.desc', { state }))], ...side);
  if (shownPassword && !locked) {
    const panel = passwordPanel();
    panel.classList.add('cv-below');
    row.append(panel);
  }
  return [row];
}
/** Whether the submitted draft is still awaiting a save result. */
let hostDraftSaving = false;

/** Description preserving line breaks via CSS white-space. */
function descText(text: string): HTMLElement {
  return node('span', 'sp-desc lair-wrap', text);
}

/** v2 row with name, description and an optional right control area only when side exists. */
function cvRow(id: string, title: string, desc: Node[], ...side: HTMLElement[]): HTMLElement {
  const element = node('div', 'sp-row');
  if (id) element.id = id;
  element.append(cvLabel(title, desc));
  if (side.length) {
    const actions = node('div', 'cv-side');
    actions.append(...side);
    element.append(actions);
  }
  return element;
}

/** One section with a heading and content. */
function cvSection(id: string, title: string, ...content: Node[]): HTMLElement {
  const section = node('section', 'cv-section');
  section.setAttribute('aria-labelledby', id);
  section.append(sectionHead(id, title), ...content);
  return section;
}

function cvCard(...rows: Node[]): HTMLElement {
  const card = node('div', 'sp-card cv-card');
  card.append(...rows);
  return card;
}

/**
 * Share the name and address save handler between Save clicks and inline retry.
 * Show success and failure inline. Preserve hostDraft on failure so field values remain.
 */
async function saveRoute(rowId = 'row-remote-route-save'): Promise<void> {
  if (busy || !status) return;
  const saved = status.settings;
  const hostName = fieldValue('remote-host-name', saved.hostName);
  const addresses = fieldValue('remote-addresses', '').split(/\s+/).filter(Boolean);
  // Warn and block saving unless Tailscale listener, external listener and Tailscale sharing ports are within 1–65535. Keep saved values for absent fields.
  // While Tailscale sharing is active (listener step on), send unchanged saved sharing and listener ports because fields are locked and the backend rejects edits too.
  const portsLocked = tsServeIsOn();
  const tsPort = portsLocked ? saved.tailscale.port : portField('remote-ts-port', saved.tailscale.port, t('remote.route.tsPortTitle'));
  const cfPort = portField('remote-cf-port', saved.cloudflare.port, t('remote.route.cfPortTitle'));
  const servePort = portsLocked ? (saved.tailscale.servePort ?? 443) : portField('remote-serve-port', saved.tailscale.servePort ?? 443, t('remote.route.servePortTitle'));
  if (tsPort === null || cfPort === null || servePort === null) return;
  if (tsPort === cfPort) { toast(t('remote.route.portSame'), 5000); return; }
  const tailscale: { port?: number; servePort?: number } = {};
  if (tsPort !== saved.tailscale.port) tailscale.port = tsPort;
  if (servePort !== (saved.tailscale.servePort ?? 443)) tailscale.servePort = servePort;
  const cloudflare: { port?: number } = cfPort !== saved.cloudflare.port ? { port: cfPort } : {};
  busy = true; hostDraftSaving = true; renderRemoteSettings(true);
  await runRowSave(rowId, async () => {
    // Submit name, addresses and ports in one save-settings call to restart remote access only once.
    const result = await window.lair.remote.host({ kind: 'save-settings', settings: { hostName, addresses,
      ...(Object.keys(tailscale).length ? { tailscale } : {}), ...(Object.keys(cloudflare).length ? { cloudflare } : {}) } });
    status = result.status;
    delete hostDraft.name; delete hostDraft.addresses; delete hostDraft.tsPort; delete hostDraft.cfPort; delete hostDraft.servePort;
  }, () => { busy = false; hostDraftSaving = false; renderRemoteSettings(true); paintRowSaves(); }, () => saveRoute(rowId), { keptDraft: true, retryClosed: () => status?.controlLocked ? t('remote.route.lockedRetry') : null });
}

/** Return fallback for absent port fields. For values outside the integer range 1–65535, show a toast and return null. */
function portField(id: string, fallback: number, name: string): number | null {
  const raw = fieldValue(id, String(fallback)).trim();
  const value = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  if (isValidServePort(value)) return value;
  toast(t('remote.route.portInvalid', { name }), 5000);
  return null;
}

function draftInput(id: string, keyName: keyof typeof hostDraft, saved: string, placeholder: string): HTMLInputElement {
  const element = input(id, hostDraft[keyName] ?? saved, placeholder);
  element.addEventListener('input', () => { hostDraft[keyName] = element.value; });
  return element;
}

/** Details contains Tailscale listener, external listener and Tailscale sharing port fields plus a save row using saveRoute. */
function portsSection(value: RemoteStatus): HTMLElement {
  const settings = value.settings;
  const portsLocked = tsServeIsOn();
  const portRow = (rowId: string, title: string, desc: string, field: HTMLInputElement, lockable = false): HTMLElement => {
    field.inputMode = 'numeric';
    const lockedHere = lockable && portsLocked;
    if (lockedHere) field.disabled = true;
    return cvRow(rowId, title, [descText(lockedHere ? `${desc}\n${t('remote.route.portLockedWhileOpen')}` : desc)], field);
  };
  const saveRow = node('div', 'sp-row');
  saveRow.id = 'row-remote-ports-save';
  const saveSide = node('div', 'cv-side');
  saveSide.append(button(t('remote.route.save'), () => { void saveRoute('row-remote-ports-save'); }, { primary: true, disabled: value.controlLocked, role: 'save-ports' }));
  saveRow.append(saveSide);
  return cvSection('cv-h-remote-route-ports', t('remote.route.portsTitle'), cvCard(
    portRow('row-remote-ts-port', t('remote.route.tsPortTitle'), t('remote.route.tsPortDesc'), draftInput('remote-ts-port', 'tsPort', String(settings.tailscale.port), t('remote.route.tsPortTitle')), true),
    portRow('row-remote-cf-port', t('remote.route.cfPortTitle'), t('remote.route.cfPortDesc'), draftInput('remote-cf-port', 'cfPort', String(settings.cloudflare.port), t('remote.route.cfPortTitle'))),
    portRow('row-remote-serve-port', t('remote.route.servePortTitle'), t('remote.route.servePortDesc'), draftInput('remote-serve-port', 'servePort', String(settings.tailscale.servePort ?? 443), t('remote.route.servePortTitle')), true),
    saveRow));
}

/** Read current fields on Save even if rendering replaced them. */
const fieldValue = (id: string, fallback: string) => el<HTMLInputElement>(id)?.value ?? fallback;

function commandRow(command: HTMLElement, title = ''): HTMLElement {
  const row = node('div', 'sp-row');
  if (title) row.append(cvLabel(title, []));
  command.classList.add('cv-below');
  row.append(command);
  return row;
}

/** Multiline example and copy button matching the Tailscale command row (rs-command) with line breaks preserved. */
function commandBlock(text: string, label: string, role: string, done: string): HTMLElement {
  const element = node('div', 'rs-command');
  element.append(node('code', 'rs-command-text is-block', text), button(label, () => { void window.lair.copyText(text).then(() => toast(done, 2500)); }, { role }));
  return element;
}

/** Local components and calls used by the Tailscale serving row in remote-tailscale-serve.ts. */
const tsServeDeps: TsServeDeps = {
  cvRow, descText, button, run, host: action => window.lair.remote.host(action), rerender: renderRemoteSettings,
  busy: () => busy, locked: () => Boolean(status?.controlLocked),
};

/** Local components and calls for remote-wizard.ts and the SSH device key list. */
const wizardDeps: WizardDeps = {
  cvRow, cvSection, cvCard, descText, button, run, rerender: renderRemoteSettings,
  busy: () => busy, locked: () => Boolean(status?.controlLocked), status: () => status,
  saveSshRoute: () => status ? changeCloudflareVia(status.settings, 'ssh') : Promise.resolve(false),
  saveCloudflareRoute: address => status ? saveCloudflareRoute(status.settings, address) : Promise.resolve(false),
  pairPanel: value => value.pairing ? pairingPanel(value.pairing, value, pairView(value)) : null,
};

/** Keep the guide visible for prompts and blockers, then reveal the invitation in step three. */
async function prepareInvite(): Promise<void> {
  if (!status) return;
  const advanced = el<HTMLDetailsElement>('more-remote-route-all');
  if (advanced) advanced.open = true;
  el('remote-route-pick')?.scrollIntoView({ block: 'center' });
  const proxy = selectedRoute(status.settings) === 'proxy';
  const address = proxy ? status.settings.addresses.find(item => tunnelOfAddress(item) === 'cloudflare') : undefined;
  if (proxy && (!status.settings.cloudflare.enabled || status.settings.cloudflare.via !== 'proxy' || !address)) {
    toast(t('remote.near.noAddress'), 5000);
    return;
  }
  const ready = proxy ? await showInvite(intentDeps, address) : await chooseInviteRoute(wizardDeps);
  if (ready && remotePageShown) revealSetting({ page: 'remote', row: 'row-remote-pair' });
}

const intentDeps: IntentDeps = {
  ...wizardDeps,
  busy: () => busy || wizardRunning(),
  prepare: prepareInvite,
  turnOn: async () => { await run({ kind: 'enable' }, t('remote.door.enabled')); return status?.state === 'on'; },
  makeCode: preferredAddress => run({ kind: 'host', request: { op: 'pairing-code', preferredAddress } }),
  openConnect: () => revealSetting({ page: 'remote-connect', row: 'remote-connect-card' }),
};

type WebBindingList = NonNullable<NonNullable<RemoteStatus['settings']['web']>['bindings']>;

/**
 * Web origins for same-router SSH tunneling. On enable add the ssh-tagged localhost and 127.0.0.1 pair to saved Tailscale origins or derive those origins from addresses if absent.
 * Remove this route's incompatible HTTPS origins. On disable remove ssh-tagged origins and restore automatic mode (empty list) if only the address-derived Tailscale set remains.
 */
function webBindingsForSsh(settings: RemoteStatus['settings'], ssh: boolean): WebBindingList {
  const auto: WebBindingList = settings.addresses.flatMap(address => {
    const origin = channelOrigin(address);
    return origin && new URL(origin).hostname.endsWith('.ts.net') ? [{ tunnel: 'tailscale' as const, channelOrigin: origin, upstreamHost: new URL(origin).host }] : [];
  });
  const saved = settings.web?.bindings;
  const kept = (saved?.length ? saved : auto).filter(item => item.ssh !== true && item.tunnel === 'tailscale');
  if (!ssh) return saved?.length && JSON.stringify(kept) !== JSON.stringify(auto) ? (saved.filter(item => item.ssh !== true)) : [];
  const port = settings.cloudflare.port;
  const suffix = port === 80 ? '' : `:${port}`;
  return [...kept, ...['localhost', '127.0.0.1'].map(host => ({ tunnel: 'cloudflare' as const, channelOrigin: `http://${host}${suffix}`, upstreamHost: `${host}${suffix}`, ssh: true }))];
}

function routeBody(value: RemoteStatus, web: WebView): Node[] {
  const settings = value.settings;
  const locked = value.controlLocked;
  const shown = selectedRoute(settings);
  // Keep unsaved edits separately for restoration across renders. Discard on successful save.
  const addresses = draftInput('remote-addresses', 'addresses', settings.addresses.join(' '), t('remote.placeholder.tailnet'));
  const suggest = button(t('remote.route.fetchTs'), () => {
    void run({ kind: 'suggest' }).then(result => {
      suggestion = result?.suggest ?? null;
      // run already rebuilt the inputs on completion. Update the draft and redraw without writing to stale fields.
      if (suggestion?.address) { hostDraft.addresses = suggestion.address; renderRemoteSettings(true); }
      else if (suggestion?.tailscaleProblem) toast(suggestion.tailscaleProblem, 6000);
    });
  }, { disabled: locked, role: 'suggest' });
  const addressRow = cvRow('row-remote-address', t('remote.route.addressTitle'), [descText(t('remote.route.addressDesc'))],
    addresses, ...(shown === 'tailscale' ? [suggest] : []));
  const name = draftInput('remote-host-name', 'name', settings.hostName, t('remote.route.namePlaceholder'));
  const nameRow = cvRow('row-remote-name', t('remote.route.nameTitle'), [descText(t('remote.route.nameDesc'))], name);
  const saveRow = node('div', 'sp-row');
  saveRow.id = 'row-remote-route-save';
  const saveSide = node('div', 'cv-side');
  saveSide.append(button(t('remote.route.save'), () => { void saveRoute(); }, { primary: true, disabled: locked, role: 'save-route' }));
  saveRow.append(saveSide);
  const addressCard = cvCard(addressRow, nameRow, ...webAddressRows(web), saveRow);
  addressCard.id = 'remote-route-card';
  const picker = cvRow('row-remote-route-pick', t('remote.route.path'), [descText(t(ROUTE_DESC_KEY[shown]))], routePicker(shown));
  const guide = cvSection('cv-h-remote-wizard', t('remote.wizard.title'), cvCard(picker, ...wizardRows(wizardDeps, shown)));
  const extra = shown === 'ssh' ? sshKeysSection(wizardDeps) : shown === 'cloudflare' ? cloudflareSection(wizardDeps) : null;
  return [
    guide,
    shown === 'tailscale' ? tailscaleSection(value) : externalSection(value, shown),
    ...(extra ? [extra] : []),
    portsSection(value),
    cvSection('cv-h-remote-route-address', shellText('shell.remoteRoute.sectionAddress'), addressCard),
    cvSection('cv-h-remote-route-password', t('remote.pw.title'), cvCard(...passwordRows(value))),
  ];
}

function tailscaleSection(value: RemoteStatus): HTMLElement {
  const settings = value.settings;
  const tsSwitch = switchInput('remote-ts-toggle', t('remote.route.tsTitle'), settings.tailscale.enabled, value.controlLocked,
    checked => { void run({ kind: 'save-settings', settings: { tailscale: { enabled: checked } } }); });
  const tsRow = cvRow('row-remote-tailscale', t('remote.route.tsTitle'), [descText(t('remote.route.tsDesc'))], tsSwitch);
  const serve = tailscaleServeCommand(settings.tailscale.port, settings.tailscale.servePort);
  const command = node('div', 'rs-command');
  command.append(node('code', 'rs-command-text', serve), button(t('remote.route.copyCommand'), () => { void window.lair.copyText(serve).then(() => toast(t('remote.route.commandCopied'), 2500)); }, { role: 'copy-command' }));
  const manual = commandRow(command, t('remote.route.command'));
  manual.id = 'more-remote-route';
  if (suggestion?.tailscaleProblem) manual.append(descText(suggestion.tailscaleProblem));
  return cvSection('cv-h-remote-route-guide', t('remote.route.pickTailscale'), cvCard(tsRow, tsServeRow(tsServeDeps), manual));
}

function externalSection(value: RemoteStatus, cfShown: CloudflareVia): HTMLElement {
  const settings = value.settings;
  const locked = value.controlLocked;
  const via = settings.cloudflare.via ?? 'cloudflare';
  // To enable a Cloudflare family method differing from the saved route type, first change type using the same confirmation and save.
  // For SSH that save enables the route and stores web origins, completing the action. For an unchanged type use the existing enable save.
  const cfSwitch = switchInput('remote-cf-toggle', t(ROUTE_USE_KEY[cfShown]), settings.cloudflare.enabled && via === cfShown, locked, (checked, box) => {
    if (!checked) {
      void run({ kind: 'save-settings', settings: { cloudflare: { enabled: false } } });
      return;
    }
    void (async () => {
      if (cfShown !== via) {
        const saved = await changeCloudflareVia(settings, cfShown);
        if (!saved) { box.checked = false; return; }
        if (cfShown === 'ssh') return;
      }
      // Save ssh-tagged web origins when enabling SSH. On disable the host cleans up incompatible SSH origins.
      await run({ kind: 'save-settings', settings: { cloudflare: { enabled: true }, ...(cfShown === 'ssh' ? { web: { bindings: webBindingsForSsh(settings, true) } } : {}) } });
    })();
  });
  const external = settings.addresses.map(item => { try { return new URL(item).hostname; } catch { return ''; } }).find(host => host && !host.toLowerCase().endsWith('.ts.net'));
  const guide = routeGuide({ tailscalePort: settings.tailscale.port, externalPort: settings.cloudflare.port,
    placeholders: { tunnelName: t('remote.route.ph.tunnelName'), credentials: t('remote.route.ph.credentials'), certificate: t('remote.route.ph.certificate'), privateKey: t('remote.route.ph.privateKey'),
      sshUser: t('remote.route.ph.sshUser'), sshHost: t('remote.route.ph.sshHost') },
    ...(external ? { address: external } : {}) });
  // Enable row for the selected method. All three share row-remote-cf and vary only the name and description.
  const cfRow = cvRow('row-remote-cf', t(ROUTE_USE_KEY[cfShown]), [descText(t('remote.route.cfSwitchDesc', { port: settings.cloudflare.port }))], cfSwitch);
  const sshLines = [
    line(t('remote.route.sshServer')),
    line(t('remote.route.sshCommand', { port: settings.cloudflare.port })),
    commandRow(commandBlock(guide.ssh.command, t('remote.route.copyCommand'), 'copy-ssh', t('remote.route.commandCopied'))),
    line(t('remote.route.sshNot47881', { port: settings.tailscale.port })),
    line(t('remote.route.sshAppAddress')),
    commandRow(commandBlock(guide.ssh.appAddress, t('remote.web.copyAddress'), 'copy-ssh-app', t('remote.web.copiedAddress'))),
    line(t('remote.route.sshWebAddress')),
    commandRow(commandBlock(guide.ssh.webAddress, t('remote.web.copyAddress'), 'copy-ssh-web', t('remote.web.copiedAddress'))),
    line(t('remote.route.sshCode')),
  ];
  const cloudflareLines = [
    line(t('remote.route.cfExample')),
    commandRow(commandBlock(guide.cloudflared, t('remote.route.copyExample'), 'copy-cloudflared', t('remote.route.cfCopied'))),
    line(t('remote.route.accessNote')),
  ];
  const proxyLines = [
    ...guide.notes.map((note, index) => line(wireLocal(guide.notesI18n[index], note))),
    line(t('remote.route.caddyExample')),
    commandRow(commandBlock(guide.caddy, t('remote.route.copyCaddy'), 'copy-caddy', t('remote.route.caddyCopied'))),
    line(t('remote.route.nginxExample')),
    commandRow(commandBlock(guide.nginx, t('remote.route.copyNginx'), 'copy-nginx', t('remote.route.nginxCopied'))),
  ];
  const lines = cfShown === 'ssh' ? sshLines : cfShown === 'proxy' ? proxyLines : cloudflareLines;
  const instructions = fold(`more-remote-${cfShown}`, t('remote.route.guideTitle'), lines);
  return cvSection('cv-h-remote-route-guide', t(ROUTE_PICK_KEY[cfShown]), cvCard(cfRow, instructions));
}

type CloudflareVia = Exclude<RouteView, 'tailscale'>;
const ROUTE_VIEWS: readonly RouteView[] = ['tailscale', 'ssh', 'cloudflare', 'proxy'];
const ROUTE_PICK_KEY = { tailscale: 'remote.route.pickTailscale', ssh: 'remote.route.pickSsh', cloudflare: 'remote.route.pickCloudflare', proxy: 'remote.route.pickProxy' } as const;
const ROUTE_DESC_KEY = { tailscale: 'remote.route.pickTailscaleDesc', ssh: 'remote.route.pickSshDesc', cloudflare: 'remote.route.pickCloudflareDesc', proxy: 'remote.route.pickProxyDesc' } as const;
const ROUTE_USE_KEY = { ssh: 'remote.route.useSsh', cloudflare: 'remote.route.useCloudflare', proxy: 'remote.route.useProxy' } as const;
/** Access password row text keys by method (via). */
const PASSWORD_SHOWN_KEY = { ssh: 'remote.pw.shownOnceSsh', cloudflare: 'remote.pw.shownOnce', proxy: 'remote.pw.shownOnceProxy' } as const;
const PASSWORD_NONE_KEY = { ssh: 'remote.pw.noneSsh', cloudflare: 'remote.pw.none', proxy: 'remote.pw.noneProxy' } as const;
const PASSWORD_CLEAR_BODY_KEY = { ssh: 'remote.pw.clearBodySsh', cloudflare: 'remote.pw.clearBody', proxy: 'remote.pw.clearBodyProxy' } as const;

function chooseRouteView(next: RouteView): void {
  if (wizardRunning()) return;
  if (next !== 'tailscale' && tsWaitKindOf('serve')) stopTsWait('serve');
  selectRoute(next);
  renderRemoteSettings();
  document.getElementById(`remote-route-pick-${next}`)?.focus({ preventScroll: true });
}

/** When the next step targets row-remote-tailscale, select its guide before opening. Defer one turn during a press to allow redraw. */
function openTailscaleGuide(): void {
  if (wizardRunning()) { revealSetting({ page: 'remote', row: 'remote-route-pick' }); return; }
  chooseRouteView('tailscale');
  setTimeout(() => revealSetting({ page: 'remote', row: 'row-remote-tailscale' }), 0);
}

function confirmRouteChange(next: CloudflareVia): Promise<boolean> {
  return confirmDialog({ title: t('remote.route.viaTitle'), body: next === 'ssh' ? `${t('remote.route.viaBody')}\n${t('remote.route.sshBody')}` : t('remote.route.viaBody'), confirmLabel: t('remote.route.viaConfirm') });
}

async function changeCloudflareVia(settings: RemoteStatus['settings'], next: CloudflareVia): Promise<boolean> {
  const via = settings.cloudflare.via ?? 'cloudflare';
  if (via !== next && !(await confirmRouteChange(next))) return false;
  const change = next === 'ssh'
    ? { cloudflare: { via: next, enabled: true }, web: { bindings: webBindingsForSsh(settings, true) } }
    : { cloudflare: { via: next }, ...(via === 'ssh' ? { web: { bindings: webBindingsForSsh(settings, false) } } : {}) };
  const saved = await run({ kind: 'save-settings', settings: change });
  return Boolean(saved);
}

/**
 * Confirm any change from another external route. Enable type cloudflare and add https://<host> if absent, preserving other addresses.
 * Remove SSH web origins when switching from SSH as in changeCloudflareVia. Return true on save.
 */
async function saveCloudflareRoute(settings: RemoteStatus['settings'], address: string): Promise<boolean> {
  const via = settings.cloudflare.via ?? 'cloudflare';
  if (via !== 'cloudflare' && !(await confirmRouteChange('cloudflare'))) return false;
  const addresses = settings.addresses.includes(address) ? settings.addresses : [...settings.addresses, address];
  const result = await run({ kind: 'save-settings', settings: { cloudflare: { via: 'cloudflare', enabled: true }, addresses, ...(via === 'ssh' ? { web: { bindings: webBindingsForSsh(settings, false) } } : {}) } });
  return Boolean(result);
}

/** One tab stop per group, with wrapping arrow keys and Home/End navigation. */
function segmented<T extends string>(id: string, label: string, choices: readonly T[], selected: T,
  name: (choice: T) => string, choose: (choice: T) => void, disabled: boolean): HTMLElement {
  const group = node('div', 'sp-seg ux-seg');
  group.id = id;
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', label);
  for (const value of choices) {
    const active = value === selected;
    const choice = node('button', `se-opt${active ? ' active' : ''}`, name(value));
    choice.type = 'button';
    choice.id = `${id}-${value}`;
    choice.setAttribute('role', 'radio');
    choice.setAttribute('aria-checked', String(active));
    choice.setAttribute('aria-pressed', String(active));
    choice.tabIndex = active ? 0 : -1;
    choice.disabled = disabled;
    choice.addEventListener('click', () => choose(value));
    group.append(choice);
  }
  group.addEventListener('keydown', event => {
    const at = choices.indexOf(selected);
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    const next = step ? choices[(at + step + choices.length) % choices.length] : event.key === 'Home' ? choices[0] : event.key === 'End' ? choices[choices.length - 1] : undefined;
    if (!next || disabled) return;
    event.preventDefault();
    choose(next);
    el(`${id}-${next}`)?.focus({ preventScroll: true });
  });
  return group;
}

function routePicker(shown: RouteView): HTMLElement {
  return segmented('remote-route-pick', t('remote.route.pickAria'), ROUTE_VIEWS, shown,
    id => id === 'ssh' ? t('remote.wizard.pickSsh') : id === 'cloudflare' ? t('remote.cloudflare') : t(ROUTE_PICK_KEY[id]),
    chooseRouteView, wizardRunning());
}

/** Keep browser addresses, warnings and copy actions with the other addresses. */
function webAddressRows(web: WebView): HTMLElement[] {
  if (!web.origins.length && !web.note) return [];
  const desc = web.origins.length ? [descText(t('remote.web.openDesc'))] : [];
  if (web.note) desc.push(node('span', 'sp-desc lair-wrap share-warn is-warn', web.note));
  const row = cvRow('row-remote-web', t('remote.web.openTitle'), desc);
  for (const origin of web.origins) {
    const url = webOpenUrl(origin);
    const command = node('div', 'rs-command cv-below');
    command.append(node('code', 'rs-command-text', url), button(t('remote.web.copyAddress'), () => {
      void window.lair.copyText(url).then(() => toast(t('remote.web.copiedAddress'), 2500));
    }, { role: `copy-web-${origin}` }));
    row.append(command);
  }
  return [row];
}

// ---------------------------------------------------------------------------
// Screen viewing and control require confirmation to enable. Allow disabling even during control. Users grant permissions in OS settings.
// ---------------------------------------------------------------------------

function screenBody(value: RemoteStatus): Node[] {
  const settings = value.settings;
  const screen = value.screen;
  const locked = value.controlLocked;
  const permissionText = (entry: string) => entry === 'granted' ? t('remote.screen.perm.granted') : entry === 'not-determined' ? t('remote.screen.perm.notDetermined') : entry === 'unknown' ? t('remote.screen.perm.unknown') : t('remote.screen.perm.off');
  const toggle = switchInput('remote-screen-toggle', t('remote.screen.toggleLabel'), settings.screen.enabled, locked && !settings.screen.enabled, (checked, box) => {
    if (!checked) { void run({ kind: 'screen', enabled: false }, t('remote.screen.turnedOff')); return; }
    box.checked = false;
    void confirmDialog({ title: t('remote.screen.confirmTitle'), body: t('remote.screen.confirmBody'), confirmLabel: t('remote.screen.turnOn') })
      .then(ok => { if (ok) void run({ kind: 'screen', enabled: true }, t('remote.screen.turnedOn')); });
  });
  const allowRows = [cvRow('row-remote-screen', t('remote.screen.toggleLabel'), [descText(t('remote.screen.desc'))], toggle)];
  if (mac()) {
    allowRows.push(cvRow('row-remote-screen-permission', t('remote.screen.osPerm'),
      [descText(t('remote.screen.osPermDesc', { screen: permissionText(screen.screenPermission), input: screen.inputPermission ? t('remote.screen.perm.granted') : t('remote.screen.perm.off') }))],
      ...(screen.screenPermission !== 'granted' ? [button(t('remote.screen.openRecording'), () => { void run({ kind: 'screen-permission', which: 'screen' }); }, { role: 'perm-screen' })] : []),
      ...(!screen.inputPermission ? [button(t('remote.screen.openAccessibility'), () => { void run({ kind: 'screen-permission', which: 'input' }); }, { role: 'perm-input' })] : [])));
  }
  const viewerRow = screen.viewer
    ? cvRow('row-remote-viewer', t('remote.screen.viewerOn', { name: screen.viewer }), [],
      button(t('remote.screen.kick'), () => { void run({ kind: 'screen-kick' }, t('remote.screen.kicked')); }, { danger: true, role: 'screen-kick' }))
    : emptyRow();
  viewerRow.id = 'row-remote-viewer';
  return [
    cvSection('cv-h-remote-screen-allow', shellText('shell.remoteScreen.sectionAllow'), cvCard(...allowRows)),
    cvSection('cv-h-remote-viewer', t('remote.screen.viewerTitle'), cvCard(viewerRow)),
    foldSection(fold('more-remote-screen', t('remote.screen.moreTitle'), [
      line(t('remote.screen.moreBlocked')),
      line(t('remote.screen.moreOne')),
    ])),
  ];
}

// ---------------------------------------------------------------------------
// Show keep-awake status and instructions only. Leave OS security settings unchanged.
// ---------------------------------------------------------------------------

function keepBody(value: RemoteStatus): Node[] {
  const env = value.host;
  const keepRows: HTMLElement[] = [];
  if (env.loginMethod !== 'none') {
    keepRows.push(cvRow('row-remote-login', t('remote.keep.loginTitle'),
      mac() ? [descText(t('remote.keep.loginMac'))] : [],
      switchInput('remote-login-toggle', t('remote.keep.loginTitle'), env.openAtLogin, false, checked => { void run({ kind: 'host-options', openAtLogin: checked }, checked ? t('remote.keep.loginOn') : t('remote.keep.loginOff')); })));
  }
  const blocking = env.blocking === 'display' ? t('remote.keep.blockDisplay') : env.blocking === 'system' ? t('remote.keep.blockSystem') : '';
  keepRows.push(cvRow('row-remote-sleep', t('remote.keep.sleepTitle'), [],
    switchInput('remote-sleep-toggle', t('remote.keep.sleepTitle'), env.preventSleep, false, checked => { void run({ kind: 'host-options', preventSleep: checked }); })));
  const state = (entry: 'on' | 'off' | 'unknown') => entry === 'on' ? t('remote.keep.on') : entry === 'off' ? t('remote.keep.off') : t('remote.keep.unknown');
  let restart: { desc: string; tag: HTMLElement; ok?: boolean };
  // Automatic login only signs the user in. Without open at login nothing starts the app again.
  const signedInTag = () => env.openAtLogin ? badge(t('remote.keep.unattended'), 'ok') : badge(t('remote.keep.off'), 'warn');
  if (mac()) {
    const ready = env.fileVault === 'off' && env.autoLogin === 'on';
    const unknown = env.fileVault === 'unknown' || env.autoLogin === 'unknown';
    restart = { desc: `${t('remote.keep.autoLoginMac', { fileVault: state(env.fileVault), autoLogin: state(env.autoLogin) })}${ready && !env.openAtLogin ? t('remote.keep.enableLogin') : ''}`,
      ok: ready && env.openAtLogin,
      tag: ready ? signedInTag() : unknown ? badge(t('remote.keep.unknown'), 'muted') : badge(t('remote.keep.needLogin'), 'warn') };
  } else if (window.lair.platform === 'win32') {
    const ready = env.autoLogin === 'on';
    restart = { desc: `${t('remote.keep.autoLogonWin', { autoLogin: state(env.autoLogin) })}${ready && !env.openAtLogin ? t('remote.keep.enableLogin') : ''}`,
      ok: ready && env.openAtLogin,
      tag: ready ? signedInTag() : env.autoLogin === 'off' ? badge(t('remote.keep.needLogin'), 'warn') : badge(t('remote.keep.unknown'), 'muted') };
  } else restart = { desc: t('remote.keep.cannotCheck'), tag: badge(t('remote.keep.unknown'), 'muted') };
  restart.tag.title = restart.desc;
  // Say why in the row when it will not come back by itself; a tooltip alone cannot be read on touch screens.
  keepRows.push(cvRow('row-remote-restart', t('remote.keep.restartTitle'), restart.ok ? [] : [descText(restart.desc)], restart.tag));
  const notes = mac()
    ? [line(t('remote.keep.macAgent'), t('remote.keep.macLabel')),
      line(t('remote.keep.macFileVault'), t('remote.keep.restartLabel'))]
    : window.lair.platform === 'win32'
      ? [line(t('remote.keep.winLogin'), t('remote.keep.winLabel')), line(t('remote.keep.winRestart'), t('remote.keep.restartLabel'))]
      : env.loginMethod === 'xdg-autostart'
        ? [line(t('remote.keep.linuxXdg'), t('remote.keep.linuxLabel')), line(t('remote.keep.linuxRestart'))]
        : [line(t('remote.keep.otherOs'))];
  if (mac() && env.launchedByAgent) notes.push(line(t('remote.keep.loginAgent').trim()));
  if (blocking) notes.push(line(blocking.trim(), t('remote.keep.sleepTitle')));
  return [
    cvSection('cv-h-remote-keep', shellText('shell.remoteKeep.sectionUnattended'), cvCard(...keepRows)),
    foldSection(fold('more-remote-keep', t('remote.keep.moreTitle'), [...notes, line(t('remote.keep.moreNote'))])),
  ];
}

/** Phone notification settings appear under Notifications. Render here because the value belongs to remote access settings. */
function phoneRowBody(value: RemoteStatus): Node[] {
  const label = cvLabel(t('remote.phone.pushTitle'), [descText(t('remote.phone.pushDesc'))]);
  const side = node('div', 'cv-side');
  side.append(switchInput('remote-push-toggle', t('remote.phone.pushTitle'), value.settings.push?.enabled !== false, false, checked => { void savePush(checked); }));
  return [label, side];
}

/**
 * Share the phone notification save handler between switch changes and inline retry.
 * Show success and failure inline. Leave status unchanged on failure so redraw restores the previous value.
 */
async function savePush(checked: boolean): Promise<void> {
  if (busy) return;
  if ((status?.settings.push?.enabled !== false) === checked) { settleRowSave('row-phone-push'); return; }
  busy = true; renderRemoteSettings(true);
  await runRowSave('row-phone-push', async () => {
    const result = await window.lair.remote.host({ kind: 'host-options', pushEnabled: checked });
    status = result.status;
  }, () => { busy = false; renderRemoteSettings(true); paintRowSaves(); }, () => savePush(checked), { retryClosed: () => null });
}

// ---------------------------------------------------------------------------
// Rendering entry point
// ---------------------------------------------------------------------------

/** watchStartPage tracks actual remote settings visibility. Run wizard reads and subscribe to Cloudflare only while visible. */
let accessId = '';
let accessSecret = '';
let sshCandidates: NonNullable<RemoteHostResult['sshCandidates']> = [];
let nearby: import('../remote/shared').NearbyComputer[] = [];
let renewed = '';
let scanGeneration = 0;
let scanStream: MediaStream | null = null;
let scanTimer: number | undefined;
let scanning = false;
let shortEntry = '';
let scanError = '';

function stopScan() {
  scanGeneration++;
  window.clearTimeout(scanTimer);
  scanStream?.getTracks().forEach(track => track.stop());
  scanStream = null;
  scanning = false;
}

export function openInviteScanner(): boolean {
  if (webClient() || remoteWindow()) return false;
  revealSetting({ page: 'remote', row: 'remote-qr' });
  if (!settingsPageVisible() || settingsPageNow() !== 'remote') return false;
  if (!scanning) void scanInvite();
  return true;
}

async function scanInvite() {
  stopScan();
  const gen = scanGeneration;
  scanning = true;
  scanError = '';
  renderRemoteSettings(true);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    if (gen !== scanGeneration) { stream.getTracks().forEach(track => track.stop()); return; }
    scanStream = stream;
    const video = el<HTMLVideoElement>('remote-qr-preview');
    if (!video) { stopScan(); return; }
    video.srcObject = stream;
    await video.play();
    const canvas = node('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error();
    const deadline = Date.now() + 60000;
    function frame() {
      if (gen !== scanGeneration) return;
      if (!remotePageShown || Date.now() > deadline) { stopScan(); renderRemoteSettings(true); return; }
      const preview = el<HTMLVideoElement>('remote-qr-preview');
      if (preview?.videoWidth && preview.videoHeight) {
        canvas.width = Math.min(640, preview.videoWidth);
        canvas.height = Math.round(canvas.width * preview.videoHeight / preview.videoWidth);
        context!.drawImage(preview, 0, 0, canvas.width, canvas.height);
        const qr = jsQR(context!.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
        if (qr?.data.startsWith('lair://pair?')) {
          stopScan();
          clearConnectForm();
          setAddress(qr.data);
          intentDeps.openConnect();
          renderRemoteSettings(true);
          return;
        }
      }
      scanTimer = window.setTimeout(frame, 300);
    }
    frame();
  } catch {
    if (gen !== scanGeneration) return;
    stopScan();
    scanError = t('remote.near.camera');
    renderRemoteSettings(true);
  }
}

async function findByNumber() {
  const locator = shortEntry.replace(/\s/g, '');
  scanError = '';
  if (/^[0-9]{6}$/.test(locator)) {
    const result = await window.lair.remote.host({ kind: 'nearby', locator }).catch(() => null);
    const peers = result?.nearby?.filter(p => p.hostId);
    if (!remotePageShown) return;
    if (peers?.length === 1) {
      shortEntry = '';
      nearby = [peers[0], ...nearby.filter(p => p.address !== peers[0].address)];
      await connectNearby(peers[0]);
      return;
    }
  }
  scanError = t('remote.near.missing');
  renderRemoteSettings(true);
}

let readingNearby = false;
let discovered = false;
let pendingAddress = '';
let failedAddress = '';
let nearError = '';
let bothWays = false;

async function discover() {
  if (readingNearby || discovered || webClient()) return;
  discovered = readingNearby = true;
  void loadHosts();
  try {
    const result = await window.lair.remote.host({ kind: 'nearby' });
    nearby = result.nearby ?? [];
    sshCandidates = result.sshCandidates ?? [];
    connectKey = '';
    if (remotePageShown) renderRemoteSettings();
    else renderConnectCard();
  } catch { nearby = []; }
  finally { readingNearby = false; }
}

async function returnInvite() {
  if (!(status?.settings.addresses.length ? await showInvite(intentDeps) : await chooseInviteRoute(wizardDeps)) || !status?.pairing || status.pairing.ended) throw new Error(t('remote.near.noAddress'));
  const address = returnAddress(status.pairing.link);
  if (!address) throw new Error(t('remote.near.noAddress'));
  return { address, code: normalizePairCode(status.pairing.code), expectedHostId: status.settings.hostId };
}

async function connectNearby(peer: typeof nearby[number]) {
  if (pendingAddress || connecting || refuseUntilTerms()) return;
  pendingAddress = peer.address;
  nearError = failedAddress = '';
  renderRemoteSettings(true);
  try {
    const invite = bothWays ? await returnInvite() : undefined;
    const result = await window.lair.remote.connect({ address: peer.address, expectedHostId: peer.hostId, deviceName: '', invite });
    bothWays = false;
    if (remotePageShown) await window.lair.remote.guest({ kind: 'switch', hostId: result.hostId });
  } catch (error) {
    failedAddress = peer.address;
    nearError = plain(error);
  } finally {
    pendingAddress = '';
    renderRemoteSettings(true);
  }
}

function nearbyRows(value: RemoteStatus): HTMLElement[] {
  if (webClient()) return [];
  const rows: HTMLElement[] = [];
  // Approving an incoming connection lets that device use this computer. Show the device permission notice only for pending requests.
  if (value.requests?.length) rows.push(deviceNotice());
  for (const req of value.requests ?? []) {
    const answer = (allow: boolean) => void run({ kind: 'host', request: { op: 'answer-connection', id: req.id, allow } });
    rows.push(cvRow('request-' + req.id, t('remote.near.request', { name: req.name }), [descText(req.login)],
      button(t('remote.near.deny'), () => answer(false)), button(t('remote.near.allow'), () => answer(true), { primary: true, disabled: value.controlLocked })));
  }
  if (nearby.length) {
    rows.push(cvRow('row-remote-near-reverse', t('remote.connect.reverseLabel'), [descText(t('remote.connect.ownOnly'))],
      switchInput('remote-near-reverse', t('remote.connect.reverseLabel'), bothWays, !!pendingAddress, checked => { bothWays = checked; })));
  }
  for (const peer of nearby) {
    const failed = failedAddress === peer.address;
    const hint = failed ? nearError : pendingAddress === peer.address ? t('remote.near.waiting') : t(peer.sameOwner ? 'remote.near.same' : 'remote.near.other');
    rows.push(cvRow('near-' + peer.hostId, peer.name, [descText(hint)],
      button(t(failed ? 'remote.near.fix' : 'remote.near.connect'), () => {
        const saved = hosts.find(item => item.hostId === peer.hostId);
        if (saved && !bothWays) { if (!refuseUntilTerms()) void window.lair.remote.guest({ kind: 'switch', hostId: saved.hostId }).catch(error => {
          failedAddress = peer.address; nearError = plain(error); renderRemoteSettings(true);
        }); }
        else void connectNearby(peer);
      }, { disabled: !!pendingAddress || connecting || busy })));
  }
  const camera = button(scanning ? commonText('common.cancel') : t('remote.near.scan'), () => {
    if (scanning) { stopScan(); renderRemoteSettings(true); }
    else void scanInvite();
  });
  const preview = node('video');
  preview.id = 'remote-qr-preview';
  preview.setAttribute('data-secret', '');
  preview.autoplay = preview.muted = true;
  preview.width = 240;
  if (scanStream) preview.srcObject = scanStream;
  const entry = node('input', 'lair-input');
  entry.id = 'remote-short-entry';
  entry.inputMode = 'numeric';
  entry.maxLength = 7;
  entry.placeholder = '123 456';
  entry.setAttribute('aria-label', t('remote.near.short'));
  entry.setAttribute('data-secret', '');
  entry.value = shortEntry;
  entry.oninput = () => { shortEntry = entry.value; };
  entry.onkeydown = event => { if (event.key === 'Enter') void findByNumber(); };
  rows.push(cvRow('remote-qr', t('remote.near.qr'), scanning ? [preview] : [], camera));
  rows.push(cvRow('remote-short', t('remote.near.short'), scanError ? [descText(scanError)] : [], entry,
    button(t('remote.near.connect'), () => void findByNumber(), { disabled: !!pendingAddress })));
  return rows;
}

let remotePageShown = false;

/** Run on each settings render. Rebuild only groups whose state changed. */
export function renderRemoteSettings(force = false): void {
  renderHosts(force);
  // A host status update must not replace a field during typing or IME composition.
  // Direct edits still request a forced render in their input handlers.
  renderConnectCard(force && !typingField(document.activeElement));
  if (remoteWindow()) { renderGuestCard(); renderDeviceRemote(); return; }
  if (!status) return;
  const value = status;
  ensureTsServeRead(tsServeDeps);
  // Start reads and subscriptions only while visible so hidden redraws and host events cannot restart them.
  // Also check visibility directly because initial render can precede observation. Relying on the flag alone can miss subscriptions and stall progress.
  if (!remotePageShown && settingsPageNow() === 'remote' && settingsPageVisible()) { remotePageShown = true; if (!webClient()) armAutoPair(); }
  if (remotePageShown) {
    ensureWizardReads(wizardDeps);
    void discover();
    if (!webClient() && !busy && !value.controlLocked && value.state === 'on' && value.pairing?.ended === 'expired'
      && renewed !== value.pairing.expiresAt) {
      renewed = value.pairing.expiresAt;
      void intentDeps.makeCode();
    }
  }
  // Discard the single-display password on remote screen lock. It is already masked and must stay hidden after unlock.
  if (value.controlLocked && shownPassword) { shownPassword = ''; passwordTicket++; }
  // Freeze switch values during presses because updates before release would reverse the intended toggle.
  if (pressing) behind = true; else renderHero(value);
  const current = validCheck();
  renderLockNote(value);
  paint('check', el('remote-check'), JSON.stringify([value.state, value.problem, value.blocked, value.settings, value.listening, value.lastAccess, current, checking, checkNote, busy]),
    () => checkBody(value, current), force);
  const next = nextItems(value, current);
  const nextSection = el('remote-next-section');
  if (nextSection && nextSection.hidden !== !next.length) { if (pressing) behind = true; else nextSection.hidden = !next.length; }
  paint('next', el('remote-next'), JSON.stringify([next.map(entry => [entry.role, entry.title, entry.desc]), busy]), () => next.map(nextItem), force);
  paint('overview-more', el('remote-overview-more'), JSON.stringify([value.settings, value.listening, value.lastAccess, current]), () => overviewMore(value, current), force);
  // Compute usable addresses and guidance once for fingerprinting and rendering.
  const pair = pairView(value);
  const web = webView(value);
  // On entering setup check once whether to generate a pairing code and QR via remote-wizard.ts. Do nothing unless pending.
  void runAutoPair(value, pair.addresses.length, () => run({ kind: 'host', request: { op: 'pairing-code' } }));
  paint('pair', el('remote-pair-slot'), JSON.stringify([value.state, value.blocked, value.controlLocked, value.pairing, value.settings.addresses, value.settings.hostId, value.password.set, busy, pair, web]), () => pairBody(value, pair, web), force);
  paint('devices', el('remote-device-slot'), JSON.stringify([value.state, value.blocked, value.controlLocked, value.devices, busy]), () => devicesBody(value), force);
  // Apply remote screen lock immediately to a focused permission field even if list rendering is deferred. Redraw the list to release it after unlock.
  if (value.controlLocked) for (const select of Array.from(document.querySelectorAll<HTMLSelectElement>('#remote-device-slot select[data-role^="perm-"]'))) select.disabled = true;
  paint('nearby', el('remote-route-body'), JSON.stringify([value.controlLocked, value.requests, nearby, scanning, scanError,
    pendingAddress, failedAddress, nearError, busy, connecting, wizardRunning()]),
    () => [cvCard(...nearbyRows(value), ...intentRows(intentDeps))], force);
  paint('route', el('remote-advanced-body'), JSON.stringify([value.settings, value.controlLocked, suggestion, busy, value.password,
    shownPassword, value.webOrigins, value.state, value.blocked, web, tsServeKey(), wizardKey(), value.pairing]), () => {
    // Close context menus opened here before rebuilding to avoid retaining menus attached to old rows.
    const routeSlot = el('remote-advanced-body');
    if (routeSlot) closeContextMenuIn(routeSlot);
    return routeBody(value, web);
  }, force);
  paint('screen', el('remote-screen-body'), JSON.stringify([value.settings.screen, value.screen, value.controlLocked, busy]), () => screenBody(value), force);
  paint('keep', el('remote-keep-body'), JSON.stringify([value.host, busy]), () => keepBody(value), force);
  paint('phone', el('row-phone-push'), JSON.stringify([value.settings.push, busy]), () => phoneRowBody(value), force);
  // Redrawing the phone row clears inline save status. Restore it here even after a press deferred rendering.
  paintRowSaves();
  syncOutsideToggle(value);
}

/** Remote viewing switch for files outside the working folder. Default to enabled if absent. */
let outsideWired = false;
function syncOutsideToggle(value: RemoteStatus): void {
  const box = document.getElementById('remote-outside-toggle') as HTMLInputElement | null;
  if (!box) return;
  if (!outsideWired) {
    outsideWired = true;
    box.addEventListener('change', () => { void saveOutside(box.checked); });
  }
  if (pressing) { behind = true; return; }
  box.checked = value.settings.outsideFiles !== false;
  box.disabled = busy;
}

/**
 * Share the external file viewing save handler between switch changes and inline retry.
 * Indicate success inline and skip failure toasts. Leave status unchanged on failure so redraw restores the previous value.
 */
async function saveOutside(checked: boolean): Promise<void> {
  if (busy) return;
  if ((status?.settings.outsideFiles !== false) === checked) { settleRowSave('row-remote-outside'); return; }
  busy = true; renderRemoteSettings(true);
  await runRowSave('row-remote-outside', async () => {
    const result = await window.lair.remote.host({ kind: 'save-settings', settings: { outsideFiles: checked } });
    status = result.status;
  }, () => { busy = false; renderRemoteSettings(true); paintRowSaves(); }, () => saveOutside(checked), { retryClosed: () => null });
}

/** Compare remote name and address drafts against the latest received saved values. */
function hostDraftDirty(): boolean {
  const saved = status?.settings;
  if (!saved) return false;
  const same = (key: keyof typeof hostDraft, value: string) => hostDraft[key] === undefined || hostDraft[key] === value;
  return !(same('name', saved.hostName) && same('addresses', saved.addresses.join(' '))
    && same('tsPort', String(saved.tailscale.port)) && same('cfPort', String(saved.cloudflare.port)) && same('servePort', String(saved.tailscale.servePort ?? 443)));
}

/**
 * Use the address and name retained after the last successful registration as the connection form baseline. Count pending registration separately as saving
 * during quit preparation without prompting when leaving settings.
 */
const formBaseline = { address: '', name: '', tunnel: '' as '' | 'tailscale' | 'cloudflare' };
function connectFormDirty(): boolean {
  return Boolean(accessId || accessSecret || form.code || form.password || form.expectedHostId || form.linkHost || sshDirty()
    || form.address !== formBaseline.address || form.name.trim() !== formBaseline.name.trim() || form.tunnel !== formBaseline.tunnel);
}

/** Clear the connection form on cancellation or discard when leaving settings. Preserve completed and pending registrations. */
function clearConnectForm(): void {
  accessId = accessSecret = '';
  Object.assign(form, { address: '', addresses: [], code: '', password: '', name: '', expectedHostId: '', linkHost: '', tunnel: '', message: '', failed: false, reverse: false });
  connectFail = null;
  Object.assign(formBaseline, { address: '', name: '', tunnel: '' });
  clearSsh();
  stopTsWait('connect');
  connectKey = '';
  renderConnectCard(true);
}

/** Both windows register the connection form draft, clear codes and access passwords on settings close and protect presses. */
function wireCommon(): void {
  wirePressGuard();
  // Discard preserves successful registrations and never cancels pending ones. Results arrive via registered hosts and notifications.
  // Exclude the form from settings exit checks while the startup connection screen owns it because settings then lacks the form.
  registerSettingsDraft({ name: t('remote.draft.connect'), dirty: () => !startHosted && connectFormDirty(), saving: () => !startHosted && connecting, discard: clearConnectForm });
  // Load host history immediately on launch and retry once on failure because first-run routing depends on it.
  if (!webClient()) {
    void loadHosts(1);
    const unsubscribe = window.lair.onComputersChanged?.(() => {
      if (hostEdit.saving) return;
      if (startHosted || pendingAddress || connecting || (settingsPageVisible() && ['remote', 'remote-connect'].includes(settingsPageNow() ?? ''))) void loadHosts();
    });
    if (unsubscribe) window.addEventListener('pagehide', unsubscribe, { once: true });
  }
  // Whenever settings close, discard the connection form code and access password plus the newly generated single-display host password.
  // Refresh remaining time on reopen.
  // Preserve the connection form while the startup screen owns it because the user may be entering data there.
  const panel = el('settings-panel');
  if (panel) {
    let wasHidden = panel.classList.contains('hidden');
    new MutationObserver(() => {
      const hidden = panel.classList.contains('hidden');
      if (hidden === wasHidden) return;
      wasHidden = hidden;
      if (hidden) { forgetShownPassword(); if (!startHosted) { forgetConnectSecrets(); stopTsWait('connect'); } } else ensurePairClock();
    }).observe(panel, { attributes: true, attributeFilter: ['class'] });
  }
}

/** Page sections stay in the shell. Only the contents of each slot are repainted. */
function setupRemoteSections(): void {
  const door = el('row-remote-door');
  door?.classList.add('sp-row');
  door?.classList.remove('rs-hero-row');
  door?.querySelector('.sp-label')?.classList.remove('rs-hero-text');
  door?.querySelector('.sp-label > span')?.classList.add('cv-name');
  el('remote-state')?.classList.add('cv-desc');
  for (const id of ['remote-hero-icon', 'remote-badge']) {
    const mark = el(id);
    if (mark) { mark.hidden = true; mark.className = ''; }
  }
  el('row-remote-outside')?.querySelector('[data-cv-desc]')?.remove();

  // The device instructions now share the pairing card, including when access is off.
  el('more-remote-pair')?.remove();
  const overview = fold('more-remote-overview', t('remote.check.details'), []);
  overview.querySelector('.cv-fold-body')!.id = 'remote-overview-more';
  el('more-remote-overview')?.remove();
  el('remote-check-section')?.after(foldSection(overview));

  const advanced = node('details', 'sv-more sv-advanced');
  advanced.id = 'more-remote-route-all';
  const summary = node('summary');
  summary.append(node('span', '', t('remote.wizard.more')), node('span', 'cv-chev'));
  const body = node('div', 'sv-more-body');
  body.id = 'remote-advanced-body';
  advanced.append(summary, body);
  el('remote-next-section')?.after(advanced);
}

export function wireRemoteSettings(): void {
  wireCommon();
  wireDeviceMenu();
  el('row-notify-os')?.querySelector('[data-cv-desc]')?.remove();
  for (const id of ['row-notify-os', 'row-notify-host', 'row-remote-door', 'row-remote-outside']) {
    const toggle = el(id)?.querySelector(':scope > label.toggle');
    if (!toggle) continue;
    const side = node('div', 'cv-side');
    toggle.before(side);
    side.append(toggle);
  }
  if (remoteWindow()) { wireGuest(); return; }
  setupRemoteSections();
  layoutConnectBody();
  const unregisterActions = registerContextMenu({
    selector: [
      '#row-remote-route-pick', '#row-remote-connect-tunnel', '#row-remote-pair-enable', '#row-remote-check-addresses',
      '#more-remote-route', '#row-remote-wizard-actions', '#row-remote-intent-host', '#row-remote-intent-connect',
      '#row-remote-near-reverse', '#row-remote-connect-reverse', '#row-remote-revoke-all', '#row-remote-web',
      '#remote-advanced-body .cv-fold-body .sp-row:has(.rs-command)',
    ].join(', '),
    longPress: true,
    build: row => {
      const items: MenuItem[] = [];
      for (const action of Array.from(row.querySelectorAll<HTMLButtonElement | HTMLInputElement>('.cv-side button, .cv-side input[type="checkbox"], .rs-command button'))) {
        const label = action.getAttribute('aria-label') || action.textContent;
        if (!label || action.disabled) continue;
        const checked = action instanceof HTMLInputElement ? action.checked : action.getAttribute('aria-checked');
        items.push({ label, danger: action.classList.contains('btn-danger'), checked: checked === null ? undefined : checked === true || checked === 'true',
          run: () => { if (action.isConnected) action.click(); } });
      }
      return items.length ? [items] : null;
    },
  });
  window.addEventListener('pagehide', unregisterActions, { once: true });
  const unregisterTsServeMenu = registerTsServeMenu();
  window.addEventListener('pagehide', unregisterTsServeMenu, { once: true });
  // Register the wizard SSH device key row context menu and clean up pending window focus listeners.
  const unregisterSshKeyMenu = registerSshKeyMenu();
  // Track setup visibility (data-page="remote"). Prepare a pairing code and QR once on entry and stop wizard waits on close or navigation away.
  // The web workspace is a client and never generates codes automatically. Unsubscribe on pagehide.
  const watchStartPage = (): void => {
    const now = settingsPageNow() === 'remote' && settingsPageVisible();
    if (now === remotePageShown) return;
    remotePageShown = now;
    if (!now) {
      stopScan();
      shortEntry = '';
      discovered = false;
      disarmAutoPair();
      stopWizard();
      return;
    }
    if (!webClient()) armAutoPair();
    // Visible rendering starts wizard reads and Cloudflare subscriptions here. Web workspaces return earlier.
    renderRemoteSettings();
  };
  const stopShownWatch = onSettingsShown(watchStartPage);
  const stopVisibleWatch = onSettingsPageVisibility(watchStartPage);
  const stopCloseWatch = onSettingsClose(() => { stopScan(); shortEntry = ''; discovered = false; remotePageShown = false; disarmAutoPair(); stopWizard(); });
  window.addEventListener('pagehide', () => { stopScan(); remotePageShown = false; unregisterSshKeyMenu(); stopShownWatch(); stopVisibleWatch(); stopCloseWatch(); disarmAutoPair(); stopWizard(); }, { once: true });
  registerSettingsDraft({ name: t('remote.draft.hostNameAddress'), dirty: hostDraftDirty, saving: () => hostDraftSaving,
    discard: () => {
      for (const key of Object.keys(hostDraft) as Array<keyof typeof hostDraft>) delete hostDraft[key];
      // Also clear the discarded draft's save failure notice about retained input.
      clearRowSave('row-remote-route-save');
      clearRowSave('row-remote-ports-save');
      renderRemoteSettings(true);
    } });
  // Refresh remaining time whenever setup appears at device addition step three. Discard the single-display password when leaving setup.
  // The access password lives in the advanced section.
  const startPage = document.querySelector<HTMLElement>('#settings-panel .sv-page[data-page="remote"]');
  if (startPage) new MutationObserver(() => { if (startPage.hidden) forgetShownPassword(); else ensurePairClock(); }).observe(startPage, { attributes: true, attributeFilter: ['hidden'] });
  const toggle = el<HTMLInputElement>('remote-toggle');
  if (!toggle) return;
  window.lair.remote.onHostStatus(next => { status = next; renderRemoteSettings(); });
  void window.lair.remote.host({ kind: 'status' }).then(result => { status = result.status; renderRemoteSettings(true); }, () => undefined);
  toggle.addEventListener('change', () => {
    const on = toggle.checked;
    if (on) { void run({ kind: 'enable' }, t('remote.door.enabled')); return; }
    toggle.checked = true;
    void confirmDialog({ title: t('remote.door.disableTitle'), body: t('remote.door.disableBody'), confirmLabel: t('remote.door.disableConfirm'), danger: true })
      .then(ok => { if (ok) void run({ kind: 'disable' }, t('remote.door.disabled')); else renderRemoteSettings(true); });
  });
}

// ---------------------------------------------------------------------------
// Connect to another computer from a local subpage or remote window device settings under Remote.
// ---------------------------------------------------------------------------

let hosts: Array<RemoteHostEntry & { current?: boolean }> = [];
let connecting = false;
let connectKey = '';
let lastConnected: { hostName: string; shortId: string; hostId: string } | null = null;
/**
 * Connection form preserves address and name across failures and redraws.
 * Keep access password and link code in memory only during the same edit and discard on success. Without a code field, use the link code only for pasted pairing links.
 */
const form = { address: '', addresses: [] as string[], code: '', password: '', name: '', expectedHostId: '', linkHost: '', tunnel: '' as '' | 'tailscale' | 'cloudflare', message: '', failed: false,
  /** Reciprocal access defaults off. Exclude from dirty checks and baseline and reset on successful connection. */
  reverse: false };
/** Track invitation parsing failure or registration rejection for the progress checklist by code alone, independent of wording. */
let connectFail: 'invite' | 'refused' | 'reach' | null = null;

/**
 * On leaving settings clear link code and password including render comparison values. Keep address, name and guidance.
 * The main process remembers unresolved registration attempts per input for five minutes. Retry identical input to resume checking.
 */
function forgetConnectSecrets(): void {
  const hadAccess = Boolean(accessId || accessSecret);
  for (const id of ['remote-client-id', 'remote-client-secret']) {
    const input = el<HTMLInputElement>(id);
    if (input) input.value = '';
  }
  accessId = accessSecret = '';
  const hadSsh = sshDirty();
  forgetSshSecrets();
  if (!form.code && !form.password && !hadAccess && !hadSsh) return;
  form.code = ''; form.password = '';
  connectKey = '';
  renderConnectCard(true);
}

/** Host history states are pending, read or initial read failed twice (assume never connected). */
let hostsRead: 'unknown' | 'known' | 'failed' = 'unknown';
/** Track last list read failure separately to avoid presenting it as an empty registered host list. */
let hostsLoadFailed = false;
const hostsListeners: Array<() => void> = [];

/** Notify on every host list read including failures so first-run routing can resume and recheck the table. */
export function onHostsRead(run: () => void): void { hostsListeners.push(run); }

/** First-run host history exposes read status and whether any host has a first connection time (connectedAt). The interface exposes no keys. */
export function hostHistory(): { read: 'unknown' | 'known' | 'failed'; connected: boolean } {
  return { read: hostsRead, connected: hostsRead === 'known' && hosts.some(entry => Boolean(entry.connectedAt)) };
}

/** Saved computers for the header remote menu. Read the array reference directly without copying or IPC. */
export function savedHosts(): ReadonlyArray<RemoteHostEntry & { current?: boolean }> { return hosts; }

/** Saved list read state. Use 'failed' if the latest request failed. */
export function savedHostsState(): 'unknown' | 'known' | 'failed' { return hostsLoadFailed ? 'failed' : hostsRead; }

async function loadHosts(retries = 0): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { hosts = await window.lair.remote.guest({ kind: 'hosts' }) as typeof hosts; hostsRead = 'known'; hostsLoadFailed = false; break; }
    catch {
      if (attempt < retries) continue;
      hosts = [];
      hostsLoadFailed = true;
      if (hostsRead === 'unknown') hostsRead = 'failed';
      break;
    }
  }
  renderHosts();
  for (const run of hostsListeners) { try { run(); } catch { /* Keep notifying other listeners. */ } }
}

/** Whether the connection group is on the startup connection screen. */
let startHosted = false;
const localConnectSettings = () => !startHosted && !remoteWindow();
const connectTunnel = (): typeof form.tunnel => form.tunnel || (localConnectSettings() ? 'tailscale' : '');

/** Keep the original startup and connected-window form when the shared body moves. */
function layoutConnectBody(): void {
  const body = el('remote-connect-body');
  if (!body || remoteWindow()) return;
  const settings = localConnectSettings();
  for (const section of Array.from(body.querySelectorAll('.rs-section'))) {
    section.classList.toggle('cv-section', settings);
    section.querySelector('.sp-card')?.classList.toggle('cv-card', settings);
    const title = section.querySelector('h3');
    if (!title) continue;
    if (settings && title.parentElement === section) {
      const head = node('div', 'cv-section-head');
      title.before(head);
      head.append(title);
      title.classList.remove('sp-caption');
    } else if (!settings && title.parentElement?.classList.contains('cv-section-head')) {
      title.parentElement.replaceWith(title);
      title.classList.add('sp-caption');
    }
  }
}

/**
 * While startup connection is visible, place the registered hosts and add host group only there
 * and show one guidance line in settings. Restore to settings without a slot. One element shares the form, registration attempt and draft.
 */
export function mountConnectBody(slot: HTMLElement | null): void {
  if (remoteWindow()) return;
  const body = el('remote-connect-body');
  const away = el('remote-connect-away');
  if (!body) return;
  if (slot && body.parentElement !== slot) slot.append(body);
  if (startHosted === Boolean(slot)) return;
  startHosted = Boolean(slot);
  if (away) {
    if (!slot) away.after(body);
    away.hidden = startHosted;
  }
  layoutConnectBody();
  renderHosts();
  renderConnectCard();
}

/** Whether startup connection has input for Back and Skip confirmations. */
export function startConnectDirty(): boolean { return startHosted && (connectFormDirty() || hostEditDirty()); }
/** Block startup Back and Skip while awaiting a submitted registration result. */
export function connectBusy(): boolean { return connecting || hostEdit.saving; }
const connectListeners: Array<() => void> = [];
/** Notify when registration starts and after success or failure so startup can redraw blocked buttons. */
export function onConnectBusy(run: () => void): void { connectListeners.push(run); }
function notifyConnectBusy(): void {
  for (const run of connectListeners) { try { run(); } catch { /* Keep notifying other listeners. */ } }
}
function setConnecting(value: boolean): void {
  connecting = value;
  notifyConnectBusy();
}
/** Whether startup currently owns the connection group. Capture on action press to decide whether to clear input after successful saving. */
export function connectOnStart(): boolean { return startHosted; }
/** Clear connection input including secrets after startup Back or Skip saves successfully. Preserve completed and pending registrations. */
export function discardConnectInput(): void { clearConnectForm(); if (!hostEdit.saving) resetHostEdit(); renderHosts(true); }
/** Startup connection draft for quit confirmation. Append a save verification indicator during registration. */
export function startDraftNames(): string[] {
  const names: string[] = [];
  if (startHosted && (connecting || connectFormDirty())) names.push(`${t('remote.draft.startConnect')}${connecting ? t('remote.draft.checking') : ''}`);
  if (hostEditDirty() || (hostEdit.saving && !hostEditRestarting)) names.push(`${t('remote.draft.computerAddress')}${hostEdit.saving ? t('remote.draft.checking') : ''}`);
  return names;
}

let editingHostId: string | null = null;
let hostEditRestarting = false;
const hostEdit = { address: '', addresses: [] as string[], code: '', password: '', expectedHostId: '', message: '', failed: false, saving: false };

function resetHostEdit(): void { editingHostId = null; hostEditRestarting = false; Object.assign(hostEdit, { address: '', addresses: [], code: '', password: '', expectedHostId: '', message: '', failed: false, saving: false }); }

function hostEditDirty(): boolean {
  if (!editingHostId || hostEdit.saving) return false;
  const entry = hosts.find(item => item.hostId === editingHostId);
  if (!entry) return false;
  const origin = guestChannelOrigin(hostEdit.address);
  if (!origin) return Boolean(hostEdit.address.trim());
  if (origin !== entry.address) return true;
  return Boolean(hostEdit.code || hostEdit.password || hostEdit.expectedHostId);
}

function discardHostEdit(): void { if (!hostEdit.saving) resetHostEdit(); renderHosts(true); }

function setHostEditAddress(value: string): void {
  if (hostEdit.saving) return;
  const parsed = parsePairLink(value);
  const before = guestChannelOrigin(hostEdit.address);
  if (parsed && 'problem' in parsed) {
    hostEdit.address = ''; hostEdit.addresses = []; hostEdit.code = ''; hostEdit.expectedHostId = '';
    hostEdit.message = pairProblemText(parsed.problem); hostEdit.failed = true;
  } else if (parsed) {
    hostEdit.addresses = parsed.link.addresses;
    hostEdit.address = parsed.link.addresses[0] ?? '';
    hostEdit.code = parsed.link.code;
    hostEdit.expectedHostId = parsed.link.hostId;
    hostEdit.message = ''; hostEdit.failed = false;
  } else {
    hostEdit.address = value.trim();
    hostEdit.addresses = []; hostEdit.code = ''; hostEdit.expectedHostId = '';
  }
  if (guestChannelOrigin(hostEdit.address) !== before) hostEdit.password = '';
  renderHosts(true);
}

async function submitHostAddress(hostId: string, current: boolean): Promise<void> {
  const entry = hosts.find(item => item.hostId === hostId);
  if (!entry || hostEdit.saving) return;
  const parsed = parsePairLink(hostEdit.address);
  if (parsed && 'problem' in parsed) { hostEdit.message = pairProblemText(parsed.problem); hostEdit.failed = true; renderHosts(true); return; }
  const address = guestChannelOrigin(hostEdit.address);
  if (!address) { hostEdit.message = t('remote.host.needAddress'); hostEdit.failed = true; renderHosts(true); return; }
  const known = entry.knownAddresses?.includes(address) ?? false;
  if (hostEdit.expectedHostId && hostEdit.expectedHostId.toLowerCase() !== hostId.toLowerCase()) {
    hostEdit.message = t('remote.host.linkMismatch'); hostEdit.failed = true; renderHosts(true); return;
  }
  const tailscale = guestTunnelOfAddress(address) === 'tailscale';
  const code = normalizePairCode(hostEdit.code);
  if (!known && !code && tailscale) {
    hostEdit.message = t('remote.host.needLinkTailscale');
    hostEdit.failed = true; renderHosts(true); return;
  }
  if (!known && !code && !normalizePairCode(hostEdit.password)) {
    hostEdit.message = t('remote.host.needLinkOrPassword'); hostEdit.failed = true; renderHosts(true); return;
  }
  hostEdit.saving = true; hostEditRestarting = current; hostEdit.message = ''; hostEdit.failed = false; renderHosts(true); notifyConnectBusy();
  try {
    await window.lair.remote.guest({ kind: 'update-address', hostId, address,
      ...(code ? { code: hostEdit.code } : {}), ...(code || known || tailscale ? {} : { password: hostEdit.password }),
      ...(hostEdit.expectedHostId ? { expectedHostId: hostEdit.expectedHostId } : {}) });
    hostFailures.delete(hostId);
    if (!current) { resetHostEdit(); await loadHosts(); toast(t('remote.host.addressChanged'), 3500); }
    else { await loadHosts(); }
  } catch (reason) {
    hostEdit.message = plain(reason); hostEdit.failed = true;
  } finally { hostEdit.saving = false; hostEditRestarting = false; renderHosts(true); notifyConnectBusy(); }
}

/**
 * Selecting a saved computer switches this window without restarting the app. Shared by settings row buttons and the header remote menu.
 * The main process checks unsaved text during switching. The computer pill in remote-switcher.ts reports failures.
 * Without a pill, request target switching directly from the main process and report failures with switch wording remotely or connect wording locally.
 */
const hostFailures = new Map<string, string>();
export function switchToHost(entry: Pick<RemoteHostEntry, 'hostId' | 'hostName'>): void {
  if (refuseUntilTerms()) return;
  if (!settingsPageVisible() && switchWindowTo(entry.hostId)) return;
  hostFailures.delete(entry.hostId);
  renderHosts(true);
  const switching = remoteWindow();
  void window.lair.remote.guest({ kind: 'switch', hostId: entry.hostId })
    .catch(reason => {
      hostFailures.set(entry.hostId, switching ? t('remote.hosts.switchFailed', { reason: plain(reason) }) : t('remote.hosts.connectFailed', { reason: plain(reason) }));
      renderHosts(true);
    });
}

/** Registered hosts. Each row offers address copying, address editing and local registration removal. */
function renderHosts(force = false): void {
  paint('hosts', el('remote-hosts'), JSON.stringify([startHosted, hosts, hostsLoadFailed, remoteWindow() ? connection?.hostId : null, editingHostId, hostEdit, connecting]), () => {
    if (hostsLoadFailed) return [node('div', 'rs-empty', t('remote.hosts.loadFailed'))];
    if (!hosts.length && localConnectSettings()) return [emptyRow()];
    // The start screen omits the empty list (start-board.css hides its section).
    if (!hosts.length && startHosted) return [];
    if (!hosts.length) return [node('div', 'rs-empty', remoteWindow() ? t('remote.hosts.emptyRemote') : t('remote.hosts.empty'))];
    return hosts.flatMap(entry => {
      const sub = t('remote.hosts.sub', { address: entry.address, id: entry.shortId, name: entry.deviceName, time: formatRelativeTime(entry.registeredAt, Date.now(), { inline: true }) });
      const parts: HTMLElement[] = [];
      const locked = hostEdit.saving;
      const copy = button(t('remote.hosts.copy'), () => { void window.lair.copyText(entry.address).then(() => toast(t('remote.hosts.copied'), 2500)); }, { role: `copy-${entry.hostId}`, disabled: locked });
      const edit = button(t('remote.hosts.edit'), () => {
        if (hostEdit.saving) return;
        editingHostId = entry.hostId;
        Object.assign(hostEdit, { address: entry.address, addresses: entry.knownAddresses ?? [entry.address], code: '', password: '', expectedHostId: '', message: '', failed: false, saving: false });
        renderHosts(true);
      }, { role: `edit-${entry.hostId}`, disabled: locked || (editingHostId !== null && editingHostId !== entry.hostId) });
      const forget = button(t('remote.hosts.forget'), () => {
        void confirmDialog({ title: t('remote.hosts.forgetTitle', { name: entry.hostName }), body: t('remote.hosts.forgetBody'), confirmLabel: t('remote.hosts.forgetConfirm'), danger: true })
          .then(ok => { if (ok) void window.lair.remote.guest({ kind: 'forget', hostId: entry.hostId }).then(() => loadHosts()).catch(reason => toast(t('remote.hosts.forgetFailed', { reason: plain(reason) }), 6000)); });
      }, { danger: true, role: `forget-${entry.hostId}`, disabled: entry.current || locked });
      const side = entry.current
        ? [badge(t('remote.hosts.current'), 'info'), copy, edit, forget]
        : remoteWindow()
          ? [button(t('remote.hosts.switchButton'), () => switchToHost(entry), { role: `host-${entry.hostId}`, disabled: locked }), copy, edit, forget]
          : [button(t('remote.hosts.connectButton'), () => switchToHost(entry), { role: `host-${entry.hostId}`, disabled: locked }), copy, edit, forget];
      const failure = hostFailures.get(entry.hostId);
      if (failure) side[0] = button(t('remote.near.fix'), () => {
        if (guestTunnelOfAddress(entry.address) === 'tailscale' && tsGuardApplies()) {
          void tsConnectGuard(tsGuardContext('connect', () => renderHosts(true)), entry.address, () => switchToHost(entry), hint => {
            hostFailures.set(entry.hostId, hint ?? failure); renderHosts(true);
          }).then(go => { if (go) switchToHost(entry); });
        } else edit.click();
      });
      parts.push(item('monitor', t('remote.computer.title'), entry.hostName, failure ?? sub, ...side));
      if (failure) {
        const human = tsHumanBox('connect');
        if (human) parts.push(human);
      }
      if (entry.current) parts.push(node('p', 'sp-desc lair-wrap', t('remote.hosts.currentNote')));
      if (editingHostId === entry.hostId) {
        const box = node('div', 'sp-card rs-form-card lair-remote-form');
        if ((entry.knownAddresses?.length ?? 0) > 1) {
          const pick = node('select', 'lair-input lair-auto-compact');
          pick.setAttribute('aria-label', t('remote.hosts.knownPick'));
          for (const addr of entry.knownAddresses ?? []) { const option = node('option', '', addr); option.value = addr; pick.append(option); }
          pick.value = hostEdit.address;
          pick.disabled = hostEdit.saving;
          pick.addEventListener('change', () => { hostEdit.address = pick.value; hostEdit.code = ''; hostEdit.password = ''; hostEdit.expectedHostId = ''; renderHosts(true); });
          const wrap = node('label', 'lair-remote-field');
          wrap.append(node('span', 'rs-field-label', t('remote.hosts.knownLabel')), pick);
          box.append(wrap);
        }
        box.append(field(`host-edit-${entry.hostId}`, t('remote.hosts.addressOrLink'), 'text', t('remote.placeholder.tailnet'), hostEdit.address, value => setHostEditAddress(value), false, hostEdit.saving));
        const origin = guestChannelOrigin(hostEdit.address);
        const tailscale = origin ? guestTunnelOfAddress(origin) === 'tailscale' : false;
        const known = origin ? (entry.knownAddresses?.includes(origin) ?? false) : false;
        if (!known) {
          if (hostEdit.code) box.append(node('p', 'sp-desc lair-wrap', t('remote.hosts.proveByCode')));
          else if (origin && !tailscale) box.append(field(`host-edit-pass-${entry.hostId}`, t('remote.hosts.password'), 'text', 'ABCD-EFGH-JKLM-NPQR', hostEdit.password, value => { hostEdit.password = value; }, true, hostEdit.saving));
          else if (origin) box.append(node('p', 'sp-desc lair-wrap', t('remote.hosts.unknownTailscale')));
        }
        if (hostEdit.message) box.append(node('p', `sp-desc lair-wrap${hostEdit.failed ? ' is-error' : ''}`, hostEdit.message));
        const actions = node('div', 'rs-actions');
        const cancel = button(commonText('common.cancel'), () => { resetHostEdit(); renderHosts(true); }, { role: 'host-edit-cancel', disabled: hostEdit.saving });
        const save = button(hostEdit.saving ? t('remote.hosts.saving') : t('remote.hosts.saveAddress'), () => { void submitHostAddress(entry.hostId, Boolean(entry.current)); }, { primary: true, disabled: hostEdit.saving, role: 'host-edit-save' });
        actions.append(cancel, save);
        box.append(actions);
        parts.push(box);
      }
      return parts;
    });
  }, force);
}

/** Connection form field below its label. Mask secret fields such as another host's password during remote screen viewing. */
function field(id: string, label: string, type: string, placeholder: string, value: string, onInput: (value: string, element: HTMLInputElement) => void, secret = false, extraDisabled = false): HTMLElement {
  const wrap = node('label', 'lair-remote-field');
  if (secret) wrap.dataset.secret = '';
  wrap.append(node('span', 'rs-field-label', label));
  const element = node('input', 'lair-input lair-remote-input');
  element.id = id;
  element.type = type;
  element.placeholder = placeholder;
  element.value = value;
  element.autocomplete = 'off';
  element.spellcheck = false;
  element.disabled = connecting || hostEdit.saving || extraDisabled;
  element.addEventListener('input', () => onInput(element.value, element));
  wrap.append(element);
  return wrap;
}

/** Choose Korean or English text strictly by parsePairLink error code. */
function pairProblemText(problem: PairLinkProblem): string {
  switch (problem) {
    case 'host-id': return t('remote.connect.linkProblem.hostId');
    case 'code': return t('remote.connect.linkProblem.code');
    case 'address': return t('remote.connect.linkProblem.address');
  }
}

/**
 * Parse pasted pairing links into address, code and expected PC ID. Ordinary input clears hidden code and expected PC ID even for the same address.
 * Preserve them only when switching via the link address picker. Clear the entered password on origin changes.
 */
function setAddress(value: string): void {
  accessId = accessSecret = '';
  // Clear previous Tailscale failures on address changes to avoid hiding new link parsing errors.
  tsFail = null;
  connectFail = null;
  // Route links containing s= to SSH without leaving the code-bearing text in the address field. Clear previous method, password and code. Discard the retained link on other input.
  if (captureSshLink(value)) {
    Object.assign(form, { address: '', addresses: [], code: '', password: '', tunnel: '', expectedHostId: '', linkHost: '', message: '', failed: false });
    renderConnectCard(true);
    return;
  }
  if (value.trim()) dropSshLink();
  const parsed = parsePairLink(value);
  const linkCode = Boolean(form.expectedHostId);
  const before = guestChannelOrigin(form.address);
  if (parsed && 'problem' in parsed) {
    // Invalid links populate no fields. Never leave raw links in the address field because they contain pairing codes
    // that could remain visible after leaving settings or during remote screen viewing.
    form.address = ''; form.addresses = []; form.code = ''; form.expectedHostId = ''; form.linkHost = '';
    form.message = pairProblemText(parsed.problem); form.failed = true; connectFail = 'invite';
  } else if (parsed) {
    const link = parsed.link;
    form.addresses = link.addresses;
    form.address = link.addresses[0];
    form.code = link.code;
    form.expectedHostId = link.hostId;
    form.linkHost = link.hostName ?? '';
    form.message = ''; form.failed = false;
  } else {
    form.address = value.trim();
    // Ordinary input bypasses the link picker. Clear hidden code and expected PC ID even on pasting the same address again.
    form.addresses = []; form.expectedHostId = ''; form.linkHost = '';
    // Preserve manually entered code text and discard only link-derived codes.
    if (linkCode) form.code = '';
  }
  const origin = guestChannelOrigin(form.address);
  if (origin !== before) form.password = '';
  if (origin) {
    const tunnel = guestTunnelOfAddress(origin);
    if (tunnel) form.tunnel = tunnel;
  } else if (!form.address.trim()) form.tunnel = '';
  renderConnectCard(true);
}

function setConnectTunnel(value: '' | 'tailscale' | 'cloudflare'): void {
  if (connectTunnel() === value) return;
  form.tunnel = value;
  form.password = '';
  renderConnectCard(true);
}

/** Form components used by remote-ssh-connect.ts. Follow connect() after successful registration. */
const sshContext: SshConnectContext = {
  deviceName: () => form.name.trim(),
  setBusy: value => { setConnecting(value); renderConnectCard(true); },
  say: (text, failed) => { form.message = text; form.failed = failed; renderConnectCard(true); },
  registered: async result => {
    lastConnected = { hostName: result.hostName, shortId: result.shortId, hostId: result.hostId };
    form.code = ''; form.password = ''; form.expectedHostId = ''; form.linkHost = ''; form.addresses = [];
    Object.assign(formBaseline, { address: form.address, name: form.name, tunnel: form.tunnel });
    form.message = remoteWindow() ? t('remote.connect.doneRemote', { name: result.hostName, id: result.shortId }) : t('remote.connect.done', { name: result.hostName, id: result.shortId });
    form.failed = false;
    await loadHosts();
    // One Connect action completes SSH connection and switches this window to the computer. The switching flow checks unsaved text.
    switchToHost({ hostId: result.hostId, hostName: result.hostName });
  },
};

/** Client Tailscale guidance only in the local desktop app. Remote windows and web clients do not read that PC's Tailscale state. */
const tsGuardApplies = (): boolean => !webClient() && !remoteWindow();
const tsGuardContext = (owner: TsOwner, rerender: () => void): TsStepContext => ({ owner, host: action => window.lair.remote.host(action), rerender });

/**
 * Client .ts.net registration failure details inside the connection card only when form.failed and form.message are set.
 * denied means local Tailscale permission denial from the tailscale-up hint. reach means registration failed at the target address and port.
 * Registration exceptions lack codes, so include server rejections here via reason too.
 */
let tsFail: { kind: 'denied'; hint: string | null } | { kind: 'reach'; address: string; port: string; reason: string } | null = null;

/** Move the former box's first line to the progress checklist as the cause and omit it from the box while the checklist is visible. */
function tsFailCause(): string {
  if (!tsFail) return '';
  // Without a command hint, as on Windows, avoid referring to a command below.
  if (tsFail.kind === 'denied') return tsFail.hint ? t('remote.connect.tsFail.denied') : t('remote.connect.tsFail.deniedNoHint');
  return t('remote.connect.tsFail.reach', { address: tsFail.address, port: tsFail.port });
}

function tsFailBox(): HTMLElement | null {
  if (!tsFail || !form.failed || !form.message) return null;
  if (tsFail.kind === 'denied' && !tsFail.hint) return null;
  const box = node('div', 'lair-ssh-fail');
  if (tsFail.kind === 'denied') {
    box.append(node('div', 'lair-ssh-routes', tsFail.hint ?? ''));
  } else {
    box.append(node('p', 'sp-desc lair-wrap', tsFail.reason));
    box.append(node('p', 'sp-desc lair-wrap', t('remote.connect.tsFail.tailnet')));
  }
  return box;
}

async function connect(skipTsGuard = false): Promise<void> {
  if (connecting || refuseUntilTerms()) return;
  tsFail = null;
  connectFail = null;
  if (sshWanted()) { await runSshConnect(sshContext); return; }
  const parsed = parsePairLink(form.address);
  if (parsed && 'problem' in parsed) { tsFail = null; connectFail = 'invite'; form.message = pairProblemText(parsed.problem); form.failed = true; renderConnectCard(true); return; }
  const address = guestChannelOrigin(form.address);
  if (!address) { form.message = t('remote.connect.needAddress'); form.failed = true; renderConnectCard(true); return; }
  const tunnel = guestTunnelOfAddress(address);
  const picked = connectTunnel();
  if (!form.code && !tunnel && !picked) { form.message = t('remote.connect.needTunnel'); form.failed = true; renderConnectCard(true); return; }
  if (!form.code && picked && tunnel && picked !== tunnel) {
    form.message = t('remote.connect.tunnelMismatch', { address: tunnel === 'tailscale' ? t('remote.tailscale') : t('remote.cloudflare'), picked: picked === 'tailscale' ? t('remote.tailscale') : t('remote.cloudflare') });
    form.failed = true; renderConnectCard(true); return;
  }
  // Match the displayed fields by preferring the method inferred from the address, then the user-selected method.
  const tailscale = (tunnel ?? picked) === 'tailscale';
  const code = normalizePairCode(form.code);
  if (!code && !tailscale && !normalizePairCode(form.password)) {
    form.message = t('remote.connect.needPassword'); form.failed = true; renderConnectCard(true); return;
  }
  // For .ts.net with local Tailscale missing, off, awaiting login or awaiting device approval, show manual steps before connecting and retry once on detection.
  if (tunnel === 'tailscale' && !skipTsGuard && tsGuardApplies()) {
    setConnecting(true); renderConnectCard(true);
    let go = true;
    try {
      go = await tsConnectGuard(tsGuardContext('connect', () => renderConnectCard(true)), address, () => { void connect(true); }, hint => {
        tsFail = { kind: 'denied', hint };
        form.message = t('remote.connect.tsCannot'); form.failed = true; renderConnectCard(true);
      });
    }
    finally { setConnecting(false); renderConnectCard(true); }
    if (!go) return;
  }
  // Use a link code first, otherwise a password for Cloudflare addresses or the address alone for Tailscale.
  const params = { address, deviceName: form.name.trim(), ...(code ? { code } : tailscale ? {} : { password: form.password }),
    ...(form.expectedHostId ? { expectedHostId: form.expectedHostId } : {}) };
  setConnecting(true); form.message = t('remote.connect.registering'); form.failed = false; renderConnectCard(true);
  try {
    const invite = form.reverse && !remoteWindow() ? await returnInvite() : undefined;
    const result = await window.lair.remote.connect({ ...params, invite, accessId, accessSecret });
    lastConnected = { hostName: result.hostName, shortId: result.shortId, hostId: result.hostId };
    // Use the code and link-derived expected PC ID only for this registration. Retain address and name as the new dirty-check baseline.
    form.code = ''; form.password = ''; form.expectedHostId = ''; form.linkHost = ''; form.addresses = []; form.tunnel = tunnel ?? form.tunnel;
    Object.assign(formBaseline, { address: form.address, name: form.name, tunnel: form.tunnel });
    form.message = remoteWindow()
      ? t('remote.connect.doneRemote', { name: result.hostName, id: result.shortId })
      : t('remote.connect.done', { name: result.hostName, id: result.shortId });
    form.failed = false;
    form.reverse = false;
  } catch (reason) {
    form.message = t('remote.connect.failed', { reason: plain(reason) });
    form.failed = true;
    // Identify host registration rejection by the machine-readable error prefix. Treat other failures as route problems.
    const refusal = screenCodeOf(reason);
    connectFail = refusal && REFUSAL_CODES.has(refusal) ? 'refused' : 'reach';
    const target = connectFail === 'reach' && tailscale && URL.canParse(address) ? new URL(address) : null;
    if (target) tsFail = { kind: 'reach', address: target.hostname, port: target.port || (target.protocol === 'https:' ? '443' : '80'), reason: plain(reason) };
  } finally {
    accessId = accessSecret = '';
    setConnecting(false);
    renderConnectCard(true);
  }
}

/** Use the same labeled fields and secret markers in the settings row layout. */
function connectSettingsPart(part: HTMLElement): HTMLElement {
  if (part.matches('label.lair-remote-field')) {
    const name = part.querySelector('.rs-field-label')!;
    const label = node('span', 'sp-label');
    label.append(node('span', 'cv-name', name.textContent ?? ''));
    const side = node('span', 'cv-side');
    side.append(part.querySelector('input, select')!);
    part.className = 'sp-row rs-connect-field';
    part.replaceChildren(label, side);
  } else if (part instanceof HTMLDetailsElement) {
    const summary = part.querySelector('summary')!;
    const body = part.querySelector('.sv-more-body')!;
    part.className = 'cv-fold';
    summary.className = 'sp-row';
    summary.replaceChildren(cvLabel(summary.textContent ?? '', []), node('span', 'cv-chev'));
    body.className = 'cv-fold-body';
    for (const child of Array.from(body.children)) connectSettingsPart(child as HTMLElement);
  } else if (!part.classList.contains('sp-row')) {
    const row = node('div', 'sp-row');
    part.classList.add('cv-below');
    row.append(part);
    return row;
  }
  return part;
}

/** Redraw the add host form on each input while preserving focus and caret. Defer until release during presses. */
function renderConnectCard(force = false): void {
  const card = el('remote-connect-card');
  if (!card) return;
  const settings = localConnectSettings();
  const key = JSON.stringify([settings, connecting, lastConnected, Boolean(accessId), Boolean(accessSecret), form, remoteWindow() ? connection?.hostName : null, form.tunnel, sshViewKey(), tsWaitKey(), tsFail, connectFail]);
  if (!force && key === connectKey) return;
  if (pressing) { behind = true; if (force) connectKey = ''; return; }
  if (!force && card.contains(document.activeElement) && typingField(document.activeElement)) return;
  connectKey = key;
  const active = document.activeElement instanceof HTMLElement && card.contains(document.activeElement) ? document.activeElement : null;
  const focused = active instanceof HTMLInputElement ? { id: active.id, at: active.selectionStart } : null;
  // Restore focus to the same button. If registration disabled it, restore after enabling only when nothing else has focus.
  const idle = !document.activeElement || document.activeElement === document.body;
  const mark = active && !focused ? focusMark(active) : idle ? connectFocus : null;
  connectFocus = null;
  const parts: HTMLElement[] = [];
  const intro = remoteWindow()
    ? t('remote.connect.introRemote', { name: connection?.hostName ?? t('remote.connect.hostFallback') })
    : t('remote.connect.intro');
  // Hide the address prompt while an SSH link hides the address field.
  if (!settings && !sshLinkTaken()) parts.push(node('p', 'sp-desc lair-wrap rs-form-intro', intro));
  const box = node('div', 'lair-remote-form');
  // For SSH links replace method, address, previous route fields and manual input with SSH steps for target, fingerprint and password.
  const linked = sshLinkTaken();
  const sshSteps = sshStepNodes(() => { void connect(); }, () => renderConnectCard(true), () => { form.message = ''; form.failed = false; });
  const nameField = field('remote-connect-name', t(settings ? 'remote.connect.optionalName' : 'remote.connect.nameField'), 'text', t('remote.connect.namePlaceholder'), form.name, value => { form.name = value; });
  if (!linked && settings) {
    const title = t('remote.connect.route');
    const pick = segmented<'tailscale' | 'cloudflare'>('remote-connect-tunnel', title, ['tailscale', 'cloudflare'] as const, connectTunnel() || 'tailscale',
      value => t(value === 'tailscale' ? 'remote.tailscale' : 'remote.cloudflare'), setConnectTunnel, connecting);
    box.append(cvRow('row-remote-connect-tunnel', title, [], pick));
  } else if (!linked) {
    const tunnelPick = node('div', 'lair-remote-tunnel-pick');
    tunnelPick.append(node('span', 'rs-field-label', t('remote.connect.route')));
    for (const [value, label] of [['tailscale', t('remote.connect.optTailscale')], ['cloudflare', t('remote.cloudflare')]] as const) {
      const wrap = node('label', 'lair-remote-tunnel-option');
      const radio = node('input');
      radio.type = 'radio';
      radio.name = 'remote-connect-tunnel';
      radio.value = value;
      radio.checked = form.tunnel === value;
      radio.disabled = connecting;
      radio.addEventListener('change', () => { if (radio.checked) setConnectTunnel(value); });
      wrap.append(radio, node('span', '', label));
      tunnelPick.append(wrap);
    }
    box.append(tunnelPick);
  }
  if (!linked) box.append(field('remote-connect-address', t('remote.hosts.addressOrLink'), 'text', t('remote.placeholder.tailnet'), form.address, value => setAddress(value)));
  if (!linked && form.addresses.length > 1) {
    const pick = node('select', 'lair-input lair-auto-compact');
    pick.id = 'remote-connect-pick';
    pick.setAttribute('aria-label', t('remote.connect.pickAria'));
    for (const entry of form.addresses) { const option = node('option', '', entry); option.value = entry; pick.append(option); }
    pick.value = form.address;
    pick.disabled = connecting;
    pick.addEventListener('change', () => { form.address = pick.value; form.tunnel = guestTunnelOfAddress(pick.value) ?? ''; accessId = accessSecret = ''; form.password = ''; renderConnectCard(true); });
    const wrap = node('label', 'lair-remote-field');
    wrap.append(node('span', 'rs-field-label', t('remote.connect.pickLabel')), pick);
    box.append(wrap);
  }
  // Match connect() by showing only the required route field. Show guidance for link codes or a code field for manually entered codes.
  // Otherwise show address alone for Tailscale, password for Cloudflare or code for unknown routes. Manually entered addresses also show a pairing code field whose value takes priority.
  const origin = guestChannelOrigin(form.address);
  const route = (origin ? guestTunnelOfAddress(origin) : null) ?? (connectTunnel() || null);
  if (!linked) {
    const codeField = (): HTMLElement => field('remote-connect-code', t('remote.connect.codeField'), 'text', t('remote.connect.codePlaceholder'), form.code, value => { form.code = value; }, true);
    if (form.code && form.expectedHostId) box.append(node('p', 'sp-desc lair-wrap', t('remote.connect.byLink')));
    else if (form.code) box.append(codeField(), ...(origin ? [] : [node('p', 'sp-desc lair-wrap', t('remote.connect.codeNeedsAddress'))]));
    else if (route === 'tailscale') {
      if (!settings) box.append(node('p', 'sp-desc lair-wrap', t('remote.connect.tailscaleOnly')));
      box.append(codeField());
    } else if (route === 'cloudflare') {
      if (origin) box.append(codeField(), details('advanced-remote-password', t('remote.near.advanced'), [field('remote-connect-password', t('remote.connect.passwordField'), 'text', 'ABCD-EFGH-JKLM-NPQR', form.password, value => { form.password = value; }, true)], !!form.password));
      else {
        if (!settings) box.append(node('p', 'sp-desc lair-wrap', t('remote.connect.cloudflareHint')));
        box.append(codeField());
      }
    } else box.append(codeField());
    box.append(nameField, ...sshSteps);
    if (origin && route === 'cloudflare') {
      box.append(details('remote-access-token', 'Cloudflare Access', [
        field('remote-client-id', 'Client ID', 'password', '', accessId, v => { accessId = v.trim(); }, true),
        field('remote-client-secret', 'Client Secret', 'password', '', accessSecret, v => { accessSecret = v.trim(); }, true),
      ], !!accessId || !!accessSecret));
    }
    const manual = sshManualNode(sshCandidates, () => renderConnectCard(true), settings);
    if (manual) box.append(manual);
  } else box.append(...sshSteps, nameField);
  if (settings) parts.push(...Array.from(box.children, child => child as HTMLElement));
  else parts.push(box);
  if (form.linkHost || form.expectedHostId) parts.push(node('p', 'sp-desc lair-wrap', t('remote.connect.linkHost', { name: form.linkHost || t('remote.connect.noName'), id: form.expectedHostId ? t('remote.connect.linkId', { id: shortHostId(form.expectedHostId) }) : '' })));
  // Offer reciprocal access only in the local computer window because a remote window represents another computer.
  if (!remoteWindow() && !linked) {
    const reverse = node('label', settings ? 'toggle' : 'lair-remote-tunnel-option');
    const reverseBox = node('input');
    reverseBox.type = 'checkbox';
    reverseBox.dataset.role = 'connect-reverse';
    reverseBox.id = 'remote-connect-reverse';
    reverseBox.checked = form.reverse;
    reverseBox.disabled = connecting;
    reverseBox.addEventListener('change', () => { form.reverse = reverseBox.checked; renderConnectCard(true); });
    if (settings) {
      reverseBox.setAttribute('aria-label', t('remote.connect.reverseLabel'));
      reverse.append(reverseBox, node('span', 'toggle-slider'));
      parts.push(cvRow('row-remote-connect-reverse', t('remote.connect.reverseLabel'), [descText(t('remote.connect.ownOnly'))], reverse));
    } else {
      reverse.append(reverseBox, node('span', '', t('remote.connect.reverseLabel')));
      parts.push(reverse);
      // The warning matters only once reciprocal access is chosen.
      if (form.reverse) parts.push(node('p', 'sp-desc lair-wrap', t('remote.connect.reverseWarning')));
    }
  }
  // Classify progress failures in remote-connect-progress.ts strictly by code. Use connectFail for invitation or registration rejection and tsFail.kind for Tailscale.
  // Read pending approval only from the waiting manual step box so transitions during login appear and stopping clears it.
  const approving = tsWaitKindOf('connect') === 'machine-auth';
  const failKind: ProgressFail | null = approving ? 'approval' : !form.failed ? null : tsFail ? (tsFail.kind === 'denied' ? 'local' : 'reach') : connectFail;
  const progress = progressList({
    connecting: connecting && !sshWanted(),
    connected: !connecting && Boolean(lastConnected) && !form.failed && Boolean(form.message),
    fail: failKind,
    cause: approving ? t('remote.connect.tsApprovalWait') : tsFail ? tsFailCause() : form.message,
    retry: () => { void connect(); },
  });
  if (progress) parts.push(progress);
  const failBox = tsFailBox();
  if (failBox) parts.push(failBox);
  else if (form.message && !(progress && (connecting || failKind))) {
    const note = node('p', `sp-desc lair-wrap lair-remote-form-note${form.failed ? ' is-error' : ''}`);
    if (form.failed) note.insertAdjacentHTML('afterbegin', icon('warning', 14, 'rs-note-icon'));
    note.append(form.message);
    note.setAttribute('role', form.failed ? 'alert' : 'status');
    parts.push(note);
  }
  // Client Tailscale manual steps for missing installation, disabled service, login or pending device approval in remote-tailscale-steps.ts.
  const tsBox = tsHumanBox('connect');
  if (tsBox) parts.push(tsBox);
  const actions = node('div', 'rs-actions');
  const cancel = node('button', 'btn btn-ghost', commonText('common.cancel'));
  cancel.type = 'button';
  cancel.dataset.role = 'connect-cancel';
  cancel.disabled = connecting || !(connectFormDirty() || form.message);
  cancel.addEventListener('click', clearConnectForm);
  const go = node('button', 'btn btn-primary', connecting ? t('remote.connect.registeringButton') : sshPrimaryLabel() ?? t('remote.connect.register'));
  go.type = 'button';
  go.dataset.role = 'connect-go';
  go.disabled = connecting || hostEdit.saving;
  go.addEventListener('click', () => { void connect(); });
  actions.append(cancel, go);
  parts.push(actions);
  if (connecting) parts.push(node('p', 'sp-desc lair-wrap', t('remote.connect.quitWarn')));
  card.replaceChildren(...(settings ? parts.map(connectSettingsPart) : parts));
  if (focused) {
    const element = document.getElementById(focused.id) as HTMLInputElement | null;
    if (element) { element.focus(); if (focused.at !== null) { try { element.setSelectionRange(focused.at, focused.at); } catch { /* Field without selection range support */ } } }
  } else if (mark) {
    const target = findMark(card, mark);
    if (target && !(target as HTMLButtonElement).disabled) target.focus({ preventScroll: true });
    else connectFocus = mark;
  }
}
let connectFocus: FocusMark | null = null;

// ---------------------------------------------------------------------------
// Remote window header connection status, connected host section, revocation and version mismatch notices
// ---------------------------------------------------------------------------

let connection: RemoteConnection | null = null;
let guestDevices: Array<DeviceView & { current?: boolean }> | null = null;
let guestBusy = false;
/** Flag possible stale lists after name, permission or revocation changes elsewhere or reconnection. Refresh once and clear when the card is visible with no operation or read pending. */
let guestDevicesStale = false;
/** Automatic reads leave the card intact unlike guestBusy button actions. */
let guestReading = false;

const phaseLabels = (): Record<RemoteConnection['phase'], string> => ({
  connecting: t('remote.phase.connecting'), connected: t('remote.phase.connected'), reconnecting: t('remote.phase.reconnecting'), revoked: t('remote.phase.revoked'),
  'version-mismatch': t('remote.phase.versionMismatch'), failed: t('remote.phase.failed'),
});

const PERMISSION_LABEL = (value: RemoteConnection['permission']) => value === 'full' ? t('remote.perm.full') : value === 'view-only' ? t('remote.perm.view') : t('remote.perm.checking');

let featuresWired = false;

/** Assume screen viewing support until the list arrives. Absence of screen-settings then means the connected computer lacks support (server edition). */
function hostScreenProvided(): boolean {
  if (window.lair.remote.mode === 'local' || !connection) return true;
  if (!featuresWired) { featuresWired = true; onHostFeaturesChange(() => { renderPill(); renderGuestCard(true); }); }
  return hostSupports('screen-settings') || !hostFeaturesKnown();
}

const noHostScreen = () => t('remote.noHostScreen');

/**
 * Show the host screen header button for full-permission devices. Enable only when connected and explain why during connection or reconnection.
 */
function renderScreenButton(): void {
  const anchor = document.getElementById('remote-pill');
  if (!anchor || !connection) return;
  let button = document.getElementById('remote-screen-btn') as HTMLButtonElement | null;
  if (!button) {
    // Keep only the icon in narrow windows, retaining the name in aria-label and tooltip.
    button = node('button', 'lair-remote-pill lair-remote-screen-btn');
    button.id = 'remote-screen-btn';
    button.type = 'button';
    button.innerHTML = icon('monitor', 14);
    button.append(node('span', 'lair-remote-screen-label', t('remote.pill.screenButton')));
    button.addEventListener('click', () => { if (connection?.phase === 'connected') openRemoteScreen(connection.hostName); });
    anchor.after(button);
  }
  const blocked = connection.phase === 'revoked' || connection.phase === 'version-mismatch';
  const webNoScreen = window.lair.appInfo.version === 'web' && typeof VideoDecoder === 'undefined';
  button.hidden = connection.permission !== 'full' || blocked || webNoScreen || !hostScreenProvided();
  button.disabled = connection.phase !== 'connected';
  button.title = connection.phase === 'connected' ? t('remote.pill.screenTitle') : t('remote.pill.screenNeedConnected');
  button.setAttribute('aria-label', button.title);
  if (blocked) closeRemoteScreen();
}

/** Header pill shows remote, host name, status and permission alongside an always visible return to this computer action. */
function renderPill(): void {
  renderScreenButton();
  const pill = document.getElementById('remote-pill');
  if (!pill || !connection) return;
  // Desktop remote-switcher.ts renders the computer pill with a name and connection dot. Render only the web pill here.
  if (!desktopPill()) {
    pill.hidden = false;
    // Truncate only the host name in narrow layouts. Keep status and permissions intact.
    const state = `${phaseLabels()[connection.phase]}${connection.permission ? ` · ${PERMISSION_LABEL(connection.permission)}` : ''}`;
    pill.replaceChildren(node('span', '', t('remote.pill.remote')), node('span', 'lair-remote-pill-host', connection.hostName), node('span', 'lair-remote-pill-state', ` · ${state}`));
    pill.dataset.phase = connection.phase;
    pill.title = t('remote.pill.title', { name: connection.hostName, id: connection.shortId, state });
    pill.setAttribute('aria-label', t('remote.pill.aria', { name: connection.hostName, phase: phaseLabels()[connection.phase] }));
  }
  // Web clients disconnect by logging out and cannot switch back to this computer.
  const back = document.getElementById('remote-return');
  if (back) back.hidden = webClient();
  if (popover) fillPopover(popover);
}

/**
 * Return to this computer in the same window in one action. Keep the connection and app running without a confirmation dialog.
 * The main process prompts for unsaved text during switching.
 */
function returnToLocal(): void {
  closePopover(false);
  // Close any remote screen view so settings remain visible if subsequent close preparation prompts about drafts.
  leaveRemoteScreen();
  resetAgain();
  if (switchWindowTo('local')) return;
  void window.lair.remote.guest({ kind: 'use-local' }).catch(reason => toast(t('remote.return.failed', { reason: plain(reason) }), 6000));
}

// ---------------------------------------------------------------------------
// The pill toggles only the connection information popover. Exclude secrets and registration removal.
// ---------------------------------------------------------------------------

let popover: HTMLElement | null = null;
let popoverHandle: PopoverHandle | null = null;

/** Treat the main process placeholder 'unknown' for missing builds as empty. */
function knownBuild(build: string | undefined): string {
  return build && build !== 'unknown' ? build : '';
}

/** Two version and build rows for host and device. Label missing values unknown. */
function versionLine(): string {
  const info = window.lair.appInfo;
  return t('remote.pop.versionHost', { version: connection?.hostVersion ? `Lair ${connection.hostVersion}` : t('remote.pop.versionUnknown'), build: knownBuild(connection?.hostBuild) || t('remote.pop.unknown') })
    + t('remote.pop.versionSelf', { version: info.version ? `Lair ${info.version}` : t('remote.pop.versionUnknown'), build: knownBuild(info.build) || t('remote.pop.unknown') });
}

function fillPopover(box: HTMLElement): void {
  if (!connection) return;
  const head = node('div', 'lair-remote-pop-head');
  const status = node('span', 'lair-remote-pop-status', phaseLabels()[connection.phase]);
  status.dataset.phase = connection.phase;
  head.append(node('span', 'lair-remote-pop-name', connection.hostName), status);
  const parts: HTMLElement[] = [head];
  if (connection.phase === 'reconnecting' || connection.phase === 'connecting') {
    parts.push(node('div', 'sp-desc lair-wrap', t('remote.pop.reconnecting', { action: webClient() ? t('remote.pop.actionWeb') : t('remote.pop.actionApp') })));
  }
  if (connection.detail) parts.push(node('div', 'sp-desc lair-wrap', connection.detail));
  const grid = node('div', 'lair-remote-pop-grid');
  const line = (label: string, ...value: Array<string | HTMLElement>) => { const cell = node('div', 'lair-remote-pop-value'); cell.append(...value); grid.append(node('div', 'lair-remote-pop-label', label), cell); };
  const copy = node('button', 'btn btn-ghost lair-remote-pop-copy', t('remote.pop.copy'));
  copy.type = 'button';
  copy.addEventListener('click', () => { if (connection) void window.lair.copyText(connection.address).then(() => toast(t('remote.pop.addressCopied'), 2500)); });
  line(t('remote.pop.address'), node('span', 'lair-remote-pop-address', connection.address), copy);
  // Omit the route row for web clients with an unknown or empty route.
  // Display cloudflare as Cloudflare and proxy as proxy. Use the generic external address label only for older hosts with no value.
  const tunnelText = tunnelLabel(connection.tunnel, connection.address);
  if (tunnelText) line(t('remote.pop.route'), tunnelText);
  line(t('remote.pop.pcNumber'), connection.shortId);
  line(t('remote.pop.permission'), `${PERMISSION_LABEL(connection.permission)}${connection.permission === 'view-only' ? t('remote.pop.viewOnlyNote') : ''}`);
  line(t('remote.pop.versionBuild'), node('span', 'lair-wrap', versionLine()));
  parts.push(grid);
  const actions = node('div', 'lair-remote-pop-actions');
  const manage = node('button', 'btn btn-ghost', t('remote.pop.manage'));
  manage.type = 'button';
  manage.addEventListener('click', () => { closePopover(false); openDeviceSettingsOverBlock(); revealSetting({ page: 'remote-device', row: webClient() ? 'row-web-remote-note' : 'remote-hosts' }); });
  const retry = node('button', 'btn btn-ghost', t('remote.pop.reconnect'));
  retry.type = 'button';
  // Web lacks local mode return and same-window reconnect. Route connection management to web guidance.
  retry.hidden = webClient() || connection.phase === 'revoked';
  retry.addEventListener('click', () => { void window.lair.remote.guest({ kind: 'reconnect' }).catch(reason => toast(t('remote.pop.reconnectFailed', { reason: plain(reason) }), 6000)); });
  const settings = node('button', 'btn btn-ghost', t('remote.pop.hostSettings'));
  settings.type = 'button';
  settings.addEventListener('click', () => {
    closePopover(false);
    revealSetting({ target: 'host', page: 'remote', row: 'remote-guest-card', reason: t('remote.pop.hostSettingsBlocked') });
  });
  const back = node('button', 'btn btn-primary', t('remote.pop.back'));
  back.type = 'button';
  back.addEventListener('click', returnToLocal);
  back.hidden = webClient();
  actions.append(manage, retry, settings, back);
  parts.push(actions);
  box.replaceChildren(...parts);
}

/** Align below the pill on open and window resize. */
function placePopover(): void {
  const pill = document.getElementById('remote-pill');
  if (!popover || !pill) return;
  const rect = pill.getBoundingClientRect();
  popover.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 388))}px`;
  popover.style.top = `${rect.bottom + 8}px`;
}

/** Close and restore pill focus if restoreFocus is set. The shared popover handles outside presses and Esc. */
function closePopover(restoreFocus: boolean): void {
  if (!popover) return;
  popoverHandle?.close();
  if (restoreFocus) document.getElementById('remote-pill')?.focus();
}

function togglePopover(): void {
  if (popover) { closePopover(true); return; }
  const pill = document.getElementById('remote-pill');
  if (!pill || !connection) return;
  const box = node('div', 'lair-remote-popover');
  box.id = 'remote-popover';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', t('remote.pop.dialog'));
  box.tabIndex = -1;
  fillPopover(box);
  popover = box;
  document.body.append(box);
  pill.setAttribute('aria-expanded', 'true');
  const handle = openPopover({
    anchor: pill, content: box, place: placePopover,
    // After the default outside press action, keep focus on the clicked input or button if it received focus. If nothing gained focus, as with an unfocusable area
    // or disabled button, restore pill focus. Esc always restores pill focus through the component.
    onClose: reason => {
      box.remove();
      popover = null;
      popoverHandle = null;
      pill.setAttribute('aria-expanded', 'false');
      if (reason === 'outside') setTimeout(() => { if (!popover && (document.activeElement === document.body || !document.activeElement)) pill.focus(); }, 0);
    },
  });
  if (!handle) {
    box.remove();
    popover = null;
    pill.setAttribute('aria-expanded', 'false');
    return;
  }
  popoverHandle = handle;
  box.focus();
}

/**
 * Cover the conversation and show reasons and next steps for revocation, unknown keys or version mismatches.
 * After revocation or unknown keys reuse the prefilled connection form. Register again with a pasted link code, Cloudflare password or Tailscale address alone.
 */
let reregistering = false;
/** Prefill the reconnect form with the registered address after revocation and preserve input across renders. */
let again = { seeded: false, address: '', addresses: [] as string[], code: '', password: '', expectedHostId: '', message: '', failed: false };
function resetAgain(): void {
  stopTsWait('again');
  again ={ seeded: false, address: '', addresses: [], code: '', password: '', expectedHostId: '', message: '', failed: false };
}
/** As in the connection form, discard hidden codes on ordinary input. Keep codes only for pasted links and link address picker changes. */
function setAgainAddress(value: string): void {
  const parsed = parsePairLink(value);
  const before = guestChannelOrigin(again.address);
  if (parsed && 'problem' in parsed) {
    again.address = ''; again.addresses = []; again.code = ''; again.expectedHostId = '';
    again.message = pairProblemText(parsed.problem); again.failed = true;
  } else if (parsed) {
    const link = parsed.link;
    again.addresses = link.addresses;
    again.address = link.addresses[0] ?? '';
    again.code = link.code;
    again.expectedHostId = link.hostId;
    again.message = ''; again.failed = false;
  } else {
    again.address = value.trim();
    again.addresses = []; again.code = ''; again.expectedHostId = '';
  }
  if (guestChannelOrigin(again.address) !== before) again.password = '';
  renderBlock(true);
}
async function submitReregister(skipTsGuard = false): Promise<void> {
  if (reregistering || !connection) return;
  const parsed = parsePairLink(again.address);
  if (parsed && 'problem' in parsed) { again.message = pairProblemText(parsed.problem); again.failed = true; renderBlock(true); return; }
  const address = guestChannelOrigin(again.address);
  if (!address) { again.message = t('remote.again.needAddress'); again.failed = true; renderBlock(true); return; }
  if (again.expectedHostId && again.expectedHostId.toLowerCase() !== connection.hostId.toLowerCase()) {
    again.message = t('remote.again.linkMismatch');
    again.failed = true; renderBlock(true); return;
  }
  const tailscale = new URL(address).hostname.endsWith('.ts.net');
  const code = normalizePairCode(again.code);
  if (!code && !tailscale && !normalizePairCode(again.password)) {
    again.message = t('remote.again.needPassword');
    again.failed = true; renderBlock(true); return;
  }
  reregistering = true; again.message = ''; again.failed = false; renderBlock(true);
  // For .ts.net when local Tailscale is missing, off, awaiting login or awaiting device approval, show manual steps before reconnecting and retry once on detection.
  if (tailscale && !skipTsGuard && tsGuardApplies()) {
    let go = true;
    try { go = await tsConnectGuard(tsGuardContext('again', () => renderBlock(true)), address, () => { void submitReregister(true); }); }
    catch { go = true; }
    if (!go) { reregistering = false; renderBlock(true); return; }
  }
  try {
    await window.lair.remote.guest({
      kind: 'reregister',
      address,
      ...(code ? { code: again.code } : {}),
      ...(code || tailscale ? {} : { password: again.password }),
    });
    again.password = ''; again.code = ''; again.addresses = []; again.expectedHostId = '';
    again.message = t('remote.again.done'); again.failed = false;
  } catch (reason) {
    again.message = t('remote.again.failed', { reason: plain(reason) }); again.failed = true;
  } finally { reregistering = false; renderBlock(true); }
}
function renderBlock(force = false): void {
  const blocking = connection && (connection.phase === 'revoked' || connection.phase === 'version-mismatch' || connection.phase === 'failed');
  let overlay = document.getElementById('remote-block');
  // Keep web content uncovered after revocation so users can copy unsaved text. Make inputs read-only and mark the pill revoked.
  if (webClient() && connection?.phase === 'revoked') { overlay?.remove(); setRemoteBlocked(false); resetAgain(); return; }
  // Notify settings when the overlay appears or disappears. Settings controls the active region and focus.
  if (!blocking) { overlay?.remove(); setRemoteBlocked(false); resetAgain(); return; }
  if (!overlay) {
    overlay = node('div', 'lair-remote-block');
    overlay.id = 'remote-block';
    overlay.setAttribute('role', 'alertdialog');
    document.body.append(overlay);
  }
  // Keep connection events from clearing fields during password entry. Redraw on address or link paste.
  const active = document.activeElement;
  const typingInput = active instanceof HTMLInputElement && overlay.contains(active);
  if (typingInput && !force && !reregistering) return;
  const box = node('div', 'lair-remote-block-box');
  const revoked = connection!.phase === 'revoked';
  const title = revoked ? t('remote.block.titleRevoked') : connection!.phase === 'version-mismatch' ? t('remote.block.titleMismatch') : t('remote.block.titleFailed');
  const detail = revoked
    ? t('remote.block.revokedDetail', { detail: connection!.detail ?? t('remote.block.revokedDefault') })
    : connection!.phase === 'version-mismatch' ? t('remote.block.mismatchDetail', { detail: connection!.detail ?? '' })
      : `${connection!.detail ?? ''}${connection!.address ? t('remote.block.address', { address: connection!.address }) : ''}`;
  box.append(node('div', 'modal-title', title), node('div', 'modal-body', detail));
  if (connection!.phase === 'version-mismatch') {
    // Show both devices' versions and builds side by side. Mark versions omitted by older hosts unknown.
    box.append(node('div', 'sp-desc lair-wrap', t('remote.block.update', { versions: versionLine() })));
  }
  // Web clients cannot register again in place, switch hosts or return locally. Refresh leads to registration or reconnection.
  if (revoked && webClient()) box.append(node('p', 'sp-desc lair-wrap', t('remote.block.webRevoked')));
  if (revoked && !webClient()) {
    if (!again.seeded) { again.seeded = true; again.address = connection!.address; }
    const origin = guestChannelOrigin(again.address);
    const tailscaleAddress = Boolean(origin && new URL(origin).hostname.endsWith('.ts.net'));
    const addressField = field('remote-reregister-address', t('remote.hosts.addressOrLink'), 'text', t('remote.block.reAddressPlaceholder'), again.address, value => setAgainAddress(value));
    box.append(addressField);
    if (again.addresses.length > 1) {
      const pick = node('select', 'lair-input lair-auto-compact');
      pick.id = 'remote-reregister-pick';
      pick.setAttribute('aria-label', t('remote.connect.pickAria'));
      for (const entry of again.addresses) { const option = node('option', '', entry); option.value = entry; pick.append(option); }
      pick.value = again.address;
      pick.disabled = reregistering;
      pick.addEventListener('change', () => {
        const before = guestChannelOrigin(again.address);
        again.address = pick.value;
        if (guestChannelOrigin(again.address) !== before) again.password = '';
        renderBlock(true);
      });
      const wrap = node('label', 'lair-remote-field');
      wrap.append(node('span', 'rs-field-label', t('remote.connect.pickLabel')), pick);
      box.append(wrap);
    }
    if (again.code) box.append(node('p', 'sp-desc lair-wrap', t('remote.connect.byLink')));
    else if (origin && !tailscaleAddress) box.append(field('remote-reregister-password', t('remote.connect.passwordField'), 'text', 'ABCD-EFGH-JKLM-NPQR', again.password, value => { again.password = value; }, true));
    else if (origin) box.append(node('p', 'sp-desc lair-wrap', t('remote.block.tailscaleLink')));
    box.querySelectorAll('input').forEach(input => { input.disabled = reregistering || input.disabled; });
    const againBtn = node('button', 'btn btn-primary', reregistering ? t('remote.block.reconnecting') : t('remote.pop.reconnect'));
    againBtn.type = 'button';
    againBtn.disabled = reregistering;
    againBtn.dataset.role = 'reregister';
    againBtn.addEventListener('click', () => { void submitReregister(); });
    const line = node('div', 'lair-remote-block-form');
    line.append(againBtn);
    box.append(node('div', 'sp-desc lair-wrap', t('remote.block.registered', { address: connection!.address, name: connection!.deviceName })), line);
    if (again.message) box.append(node('div', 'sp-desc lair-wrap', again.message));
    // Client Tailscale manual steps in remote-tailscale-steps.ts.
    const tsBox = tsHumanBox('again');
    if (tsBox) box.append(tsBox);
  }
  const local = node('button', revoked ? 'btn btn-ghost' : 'btn btn-primary', t('remote.pop.back'));
  local.type = 'button';
  local.addEventListener('click', () => { resetAgain(); void window.lair.remote.guest({ kind: 'use-local' }); });
  const manage = node('button', 'btn btn-ghost', t('remote.pop.manage'));
  manage.type = 'button';
  manage.dataset.role = 'device-settings';
  manage.addEventListener('click', () => { openDeviceSettingsOverBlock(); revealSetting({ page: 'remote-device', row: 'remote-hosts' }); });
  local.hidden = webClient();
  manage.hidden = webClient();
  const retry = node('button', 'btn btn-ghost', webClient() ? t('remote.block.reload') : t('remote.pop.reconnect'));
  retry.type = 'button';
  retry.hidden = !webClient() && revoked;
  retry.addEventListener('click', () => {
    if (webClient()) { location.reload(); return; }
    void window.lair.remote.guest({ kind: 'reconnect' }).catch(reason => toast(t('remote.pop.reconnectFailed', { reason: plain(reason) }), 6000));
  });
  const device = node('button', 'btn btn-ghost', t('remote.block.deviceSettings'));
  device.type = 'button';
  device.dataset.role = 'device-settings-other';
  device.addEventListener('click', openDeviceSettingsOverBlock);
  const actions = node('div', 'lair-remote-block-actions');
  actions.append(local, manage, retry, device);
  box.append(actions);
  const focused = active instanceof HTMLInputElement && overlay.contains(active) ? { id: active.id, at: active.selectionStart } : null;
  const typingBefore = !focused && active instanceof HTMLElement && overlay.contains(active) ? active.dataset.role ?? active.textContent : null;
  overlay.replaceChildren(box);
  // Preserve overlay focus across redraws from repeated connection events. Also retain the address caret.
  if (focused) {
    const element = document.getElementById(focused.id) as HTMLInputElement | null;
    if (element) { element.focus(); if (focused.at !== null) { try { element.setSelectionRange(focused.at, focused.at); } catch { /* Field without selection range support */ } } }
  } else if (typingBefore) Array.from(overlay.querySelectorAll<HTMLElement>('button')).find(item => (item.dataset.role ?? item.textContent) === typingBefore)?.focus();
  setRemoteBlocked(true);
}

/** Return { value } on success (undefined value for actions without results) or null on failure or busy rejection. */
async function doorAction(action: string, args: Record<string, unknown> = {}, done?: string, refetch = false): Promise<{ value: unknown } | null> {
  if (guestBusy) return null;
  guestBusy = true; renderGuestCard(true);
  try {
    const value = await window.lair.remote.guest({ kind: 'door', action, args });
    if (done) toast(done, 3500);
    // Older hosts omit list change events, so refresh after local actions too. Share the event flag to coalesce refreshes.
    if (refetch) guestDevicesStale = true;
    return { value };
  } catch (reason) {
    toast(messageOf(reason).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 6000);
    return null;
  } finally { guestBusy = false; renderGuestCard(true); void syncGuestDevices(); }
}

/** Reload the list from the host via the refresh button. */
async function refreshGuestDevices(): Promise<void> {
  guestDevicesStale = false;
  const list = await doorAction('device.list');
  if (Array.isArray(list?.value)) guestDevices = list.value as typeof guestDevices;
  renderGuestCard(true);
}

/** For an active SSH tunnel append a newline and SSH tunnel status to connection details. Otherwise return empty text. */
function sshLineFor(address: string): string {
  const origin = guestChannelOrigin(address);
  const state = origin !== null && isSshTunnelOrigin(origin) ? sshStateLine() : null;
  return state ? `\n${t('remote.tunnel.ssh')} · ${state}` : '';
}

/** Whether the remote settings card is currently visible. */
const guestCardVisible = (): boolean => settingsPageNow() === 'remote' && settingsPageVisible();

/** Mark only previously loaded lists stale and try refreshing. Ignore lists never loaded. */
function markGuestDevicesStale(): void {
  if (!guestDevices) return;
  guestDevicesStale = true;
  void syncGuestDevices();
}

/** Silently refresh once when stale, visible and idle. The paint comparison skips redraw for identical lists. */
async function syncGuestDevices(): Promise<void> {
  if (!guestDevicesStale || !guestDevices || !connection || guestBusy || guestReading || !guestCardVisible()) return;
  guestDevicesStale = false;
  guestReading = true;
  try {
    const value = await window.lair.remote.guest({ kind: 'door', action: 'device.list', args: {} });
    if (Array.isArray(value)) { guestDevices = value as typeof guestDevices; renderGuestCard(); }
  } catch { /* Suppress automatic refresh failures. */
  } finally { guestReading = false; void syncGuestDevices(); }
}

function renderGuestCard(force = false): void {
  const hostCard = document.getElementById('remote-card');
  if (hostCard) hostCard.hidden = true;
  const card = document.getElementById('remote-guest-card');
  if (!card || !connection) return;
  card.hidden = false;
  const current = connection;
  // Defer section redraws during presses and restore focus by data-role after redraw.
  paint('guest-card', card, JSON.stringify([current, guestDevices, guestBusy, hostScreenProvided(), sshStateKey()]), () => {
    // Close menus opened from this card's device rows before redrawing the list.
    closeContextMenuIn(card, '.rs-dev-row');
    const full = current.permission === 'full';
    const adminOk = current.hostDeviceAdmin === true;
    const hostRow = node('div', 'sp-row');
    hostRow.id = 'row-guest-host';
    hostRow.append(cvLabel(current.hostName, [descText(t('remote.guest.desc', { id: current.shortId, phase: phaseLabels()[current.phase], tunnel: tunnelLabel(current.tunnel, current.address) ? `${tunnelLabel(current.tunnel, current.address)} ` : '', address: current.address, os: osDisplayName(current.hostPlatform), perm: PERMISSION_LABEL(current.permission), detail: current.detail ? `\n${current.detail}` : '' }) + sshLineFor(current.address))]));
    if (!webClient()) {
      const side = node('div', 'lair-setup-side');
      side.append(button(t('remote.pop.back'), returnToLocal, { role: 'guest-return' }));
      hostRow.append(side);
    }
    const hostRows: HTMLElement[] = [hostRow];
    // Match the host screen header button. Open only while connected and explain blocking during connection or reconnection.
    if (full) hostRows.push(cvRow('row-guest-screen', t('remote.guest.screenTitle'),
      [descText(`${t('remote.guest.screenDesc')}${current.phase === 'connected' ? '' : t('remote.guest.screenNeedConnected')}${webNoScreenCodec() ? `\n${webNoCodec()}` : ''}${hostScreenProvided() ? '' : `\n${noHostScreen()}`}`)],
      button(t('remote.guest.openScreen'), () => {
        if (webNoScreenCodec()) { toast(webNoCodec(), 5000); return; }
        if (connection?.phase === 'connected') openRemoteScreen(connection.hostName);
      }, { disabled: current.phase !== 'connected' || webNoScreenCodec() || !hostScreenProvided(), role: 'guest-screen' })));
    const listRow = node('div', 'sp-row');
    listRow.id = 'row-guest-devices';
    const countLabel = node('div', 'sp-label');
    countLabel.append(node('span', 'cv-desc', guestDevices ? t(guestDevices.length === 1 ? 'remote.guest.devicesCountOne' : 'remote.guest.devicesCountMany', { n: guestDevices.length }) : ''));
    const listSide = node('div', 'lair-setup-side');
    listSide.append(button(guestDevices ? t('remote.guest.reload') : t('remote.guest.load'), () => { void refreshGuestDevices(); }, { disabled: guestBusy, role: 'guest-devices' }));
    listRow.append(countLabel, listSide);
    const parts: HTMLElement[] = [listRow];
    for (const device of guestDevices ?? []) {
      const expiry = webExpiryText(device);
      const controls: HTMLElement[] = [];
      // On newer hosts anyone can rename their own device. Only full-permission devices can rename others. Remote changes can only reduce permissions. Increases require the host.
      const canRename = device.current || (full && adminOk);
      const canLower = !device.current && full && adminOk && device.permission === 'full';
      const canRevoke = device.current || full;
      const doRename = () => {
        renameDevice(device, async name => {
          const result = await doorAction(device.current ? 'device.rename' : 'device.rename-other', device.current ? { name } : { deviceId: device.deviceId, name }, t('remote.dev.renamed', { name }), true);
          return result !== null;
        });
      };
      const doLower = () => {
        void doorAction('device.lower-permission', { deviceId: device.deviceId }, t('remote.guest.lowered', { name: device.name }), true);
      };
      const revokeLabel = device.current ? t('remote.guest.revokeSelf') : t('remote.dev.revokeConfirm');
      const doRevoke = () => {
        void confirmDialog({ title: t('remote.dev.revokeTitle', { name: device.name }), body: device.current ? t('remote.guest.revokeSelfBody') : t('remote.guest.revokeOtherBody'), confirmLabel: t('remote.dev.revokeConfirm'), danger: true })
          .then(ok => { if (ok) void doorAction('device.revoke', { deviceId: device.deviceId, confirmed: true }, t('remote.dev.revoked', { name: device.name })).then(result => { if (result) { failedRenames.delete(device.deviceId); guestDevices = guestDevices?.filter(item => item.deviceId !== device.deviceId) ?? null; renderGuestCard(true); } }); });
      };
      if (canRename) controls.push(button(t('remote.dev.rename'), doRename, { disabled: guestBusy, role: `guest-rename-${device.deviceId}` }));
      if (canLower) controls.push(button(t('remote.guest.lower'), doLower, { disabled: guestBusy, role: `guest-perm-${device.deviceId}` }));
      if (canRevoke) controls.push(button(revokeLabel, doRevoke, { danger: true, disabled: guestBusy, role: `guest-revoke-${device.deviceId}` }));
      const entry = node('div', 'sp-row rs-dev-row');
      entry.id = `row-guest-dev-${device.deviceId}`;
      deviceMenus.set(entry, () => {
        const why = busy || guestBusy ? { disabled: t('remote.dev.savingWait') } : {};
        const items: MenuItem[] = [];
        if (canRename) items.push({ label: t('remote.dev.rename'), ...why, run: doRename });
        if (canLower) items.push({ label: t('remote.guest.lower'), ...why, run: doLower });
        if (canRevoke) items.push({ label: revokeLabel, danger: true, ...why, run: doRevoke });
        return [items];
      });
      const mark = node('span', 'rs-item-icon');
      mark.innerHTML = icon(device.kind === 'desktop' ? 'monitor' : 'device-mobile-speaker', 16);
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', device.kind === 'desktop' ? t('remote.kind.desktop') : t('remote.kind.phone'));
      const label = cvLabel(device.current ? t('remote.guest.self', { name: device.name }) : device.name, [descText(`${t('remote.guest.deviceDesc', { kind: deviceKindLine(device), perm: PERMISSION_LABEL(device.permission) })}${device.registeredAt ? t('remote.guest.registered', { time: formatRelativeTime(device.registeredAt, Date.now(), { inline: true }) }) : ''}${device.lastSeenAt ? t('remote.guest.seen', { time: formatRelativeTime(device.lastSeenAt, Date.now(), { inline: true }) }) : ''}${expiry ? ` · ${expiry}` : ''}`)]);
      if (isWebDevice(device)) label.querySelector('.cv-name')?.append(badge(t('remote.dev.web'), 'info'));
      const side = node('div', 'lair-setup-side rs-item-side');
      side.append(...controls);
      entry.append(mark, label, side);
      parts.push(entry);
    }
    return [
      cvSection('cv-h-remote-guest-host', shellText('shell.remoteGuest.sectionHost'), cvCard(...hostRows)),
      cvSection('cv-h-remote-guest-devices', t('remote.guest.devices'),
        node('p', 'cv-section-desc', `${t('remote.guest.devicesLoad')}${full && !adminOk ? t('remote.guest.devicesOld') : ''}${t('remote.guest.devicesRaise')}`),
        cvCard(...parts)),
    ];
  }, force);
  // Place the web connection card immediately after the connected computer card as a sibling.
  if (webClient()) { const web = webConnectionCard(); if (card.nextElementSibling !== web) card.after(web); }
}

/**
 * Remote window device settings show the current host, registered hosts with a current marker and switching for others, add host,
 * then return to this computer. Listing, switching and adding stay in the local main process. Notifications explains that phone alerts are controlled at the host.
 */
function renderDeviceRemote(): void {
  if (connection) {
    const current = connection;
    const tone: Tone = current.phase === 'connected' ? 'ok' : current.phase === 'connecting' || current.phase === 'reconnecting' ? 'warn' : 'bad';
    paint('guest-current', el('remote-device-card'), JSON.stringify([current.hostName, current.phase, current.address, current.shortId, sshStateKey()]), () => {
      const entry = node('div', 'sp-row rs-dev-row');
      entry.id = 'row-remote-device-current';
      const mark = node('span', 'rs-item-icon');
      mark.innerHTML = icon('monitor', 16);
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', t('remote.computer.title'));
      const side = node('div', 'lair-setup-side rs-item-side');
      side.append(badge(phaseLabels()[current.phase], tone));
      entry.append(mark, cvLabel(t('remote.guest.currentTitle', { name: current.hostName }), [descText(t('remote.guest.currentSub', { address: current.address, id: current.shortId }) + sshLineFor(current.address))]), side);
      return [entry];
    });
  }
  const phone = el('row-phone-push');
  // Redraw on connection name, push value or lock changes tracked in data attributes.
  const hostName = connection?.hostName ?? t('remote.guest.nameUnknown');
  // When the host advertises the restricted channel capability, reuse the local phone notification switch in connected windows and save to the host. Show only guidance on web.
  const adminPush = !webClient() && hostSupports(GUEST_FEATURE_HOST_ADMIN);
  if (adminPush && guestPush === null && !guestPushReading) readGuestPush();
  const toggle = adminPush && guestPush !== null;
  const mayChange = connection?.permission === 'full' && connection.phase === 'connected';
  const pushKey = JSON.stringify([hostName, toggle, toggle ? guestPush : null, mayChange, guestPushBusy]);
  if (phone && (!phone.childElementCount || phone.dataset.hostName !== pushKey)) {
    const label = cvLabel(t('remote.phone.pushTitle'), [
      descText(t(toggle ? 'remote.guest.phoneDescAdmin' : 'remote.guest.phoneDesc', { name: hostName })),
    ]);
    phone.dataset.hostName = pushKey;
    phone.replaceChildren(label);
    if (toggle) {
      const side = node('div', 'cv-side');
      side.append(switchInput('remote-push-toggle', t('remote.phone.pushTitle'), guestPush !== false, !mayChange || guestPushBusy, checked => { void saveGuestPush(checked); }));
      phone.append(side);
    }
  }
}

/** Phone notification value from host state in the connected window. Null means unread. */
let guestPush: boolean | null = null;
let guestPushReading = false;
let guestPushBusy = false;

function readGuestPush(): void {
  guestPushReading = true;
  void window.lair.remote.host({ kind: 'status' }).then(result => { guestPush = result.status.settings.push?.enabled !== false; }, () => undefined)
    .finally(() => { guestPushReading = false; if (guestPush !== null) renderDeviceRemote(); });
}

/** Save phone notifications from the connected window. Leave the value unchanged on failure so redraw restores the old state. */
async function saveGuestPush(checked: boolean): Promise<void> {
  if (guestPushBusy) return;
  if ((guestPush !== false) === checked) { settleRowSave('row-phone-push'); return; }
  guestPushBusy = true; renderDeviceRemote();
  await runRowSave('row-phone-push', async () => {
    const result = await window.lair.remote.host({ kind: 'host-options', pushEnabled: checked });
    guestPush = result.status.settings.push?.enabled !== false;
  }, () => { guestPushBusy = false; renderDeviceRemote(); paintRowSaves(); }, () => saveGuestPush(checked));
}

function wireGuest(): void {
  // Host remote settings show only the connected computer. Hide local setup steps for access, method and device addition plus next steps.
  for (const id of ['remote-access-section', 'remote-route-section', 'remote-pair-section', 'remote-next-section']) { const part = el(id); if (part) part.hidden = true; }
  // Move registered hosts and add host into device remote settings with return to this computer at the end.
  const devicePage = document.querySelector<HTMLElement>('#settings-panel .sv-page[data-page="remote-device"]');
  const connectBody = el('remote-connect-body');
  if (devicePage && connectBody && webClient()) {
    // On web hide registered hosts, switching, adding and returning. Show guidance only.
    connectBody.hidden = true;
    const noteRow = node('div', 'sp-row');
    noteRow.id = 'row-web-remote-note';
    const noteLabel = node('div', 'sp-label');
    noteLabel.append(node('span', 'cv-desc', t('remote.guest.webNote')));
    noteRow.append(noteLabel);
    devicePage.append(cvSection('cv-h-remote-device-other', shellText('shell.remoteConnectTitle'), cvCard(noteRow)));
  } else if (devicePage && connectBody) {
    devicePage.append(connectBody);
    devicePage.append(cvSection('cv-h-remote-device-this', shellText('shell.remoteDevice.sectionThis'),
      cvCard(cvRow('row-remote-return', t('remote.pop.back'), [descText(t('remote.guest.returnDesc'))],
        button(t('remote.pop.back'), returnToLocal, { role: 'device-return' })))));
  }
  // The web pill toggles only connection details and leaves settings unchanged. The desktop pill opens the computer list via remote-switcher.ts.
  // The connection details command opens the popover via a custom pill event so the components avoid importing each other.
  el('remote-pill')?.addEventListener(CONNECTION_INFO_EVENT, togglePopover);
  if (!desktopPill()) el('remote-pill')?.addEventListener('click', togglePopover);
  el('remote-return')?.addEventListener('click', returnToLocal);
  window.lair.remote.onConnection(next => { if (next.phase === 'connected' && connection?.phase !== 'connected') guestPush = null; connection = next; setSettingsHostName(next.hostName); renderPill(); renderBlock(); renderGuestCard(); renderDeviceRemote(); renderHosts(); renderConnectCard(); });
  // Reload on name, permission and revocation events from other views and on reconnection greetings. Unsubscribe on page exit.
  const stopDevicesEvents = window.lair.remote.onEvent(channel => { if (channel === 'remote:devices-changed' || channel === 'remote:hello') markGuestDevicesStale(); });
  // Clear phone notification values on every settings entry and reread from the host to avoid stale external changes.
  const stopDevicesShown = onSettingsShown(() => { guestPush = null; renderDeviceRemote(); void syncGuestDevices(); });
  // SSH tunnel status updates for connection details. Unsubscribe on page exit.
  const stopSshState = watchSshState(() => { renderGuestCard(); renderDeviceRemote(); });
  // Keep subscriptions when persisted in page history because the page may return.
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    window.removeEventListener('pagehide', onPageHide);
    stopDevicesEvents();
    stopDevicesShown();
    stopSshState();
  };
  window.addEventListener('pagehide', onPageHide);
  void window.lair.remote.guest({ kind: 'state' }).then(state => {
    if (state) { connection = state as RemoteConnection; setSettingsHostName(connection.hostName); renderPill(); renderBlock(); renderGuestCard(true); renderDeviceRemote(); renderHosts(true); renderConnectCard(true); }
  }, () => undefined);
}

/**
 * Return the source name for approvals or questions answered elsewhere, in remote windows only if different from this device's registered name. Approval cards use this to detect another device.
 * Compare names for older records without source codes. Localize the stored host window label only at display time.
 */
export function answeredElsewhere(approval: Pick<Approval, 'answeredFrom' | 'answeredBy' | 'answeredDevice'>): string | null {
  const source = answeredSource(approval);
  const remote = window.lair.remote.mode === 'remote';
  const myName = connection?.deviceName ?? '';
  if (!source) return null;
  if (source.from === 'local') return remote ? t('remote.answered.hostWindow') : null;
  if (!source.name) return null;
  if (source.from === 'device') {
    if (remote && source.deviceId && connection?.deviceId) return source.deviceId === connection.deviceId ? null : source.name;
    return remote && source.name === myName ? null : source.name;
  }
  if (remote ? source.name === myName : source.hostText) return null;
  return source.hostText ? t('remote.answered.hostWindow') : source.name;
}

registerSettingsDraft({ name: t('remote.draft.computerAddress'), dirty: hostEditDirty, saving: () => hostEdit.saving && !hostEditRestarting, discard: discardHostEdit });
