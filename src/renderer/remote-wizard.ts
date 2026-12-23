/**
 * Wizard for access from other devices atop connection route settings.
 * Select a route (Tailscale or SSH) and press Start once to run sequentially. Pause only for user prompts such as macOS Sharing, Windows UAC, Linux administrator password
 * or Tailscale confirmation. Derive steps from current settings, SSH, listener and pairing code each time. Store only blockers separately.
 * Use only response code and phase for decisions. remote-settings.ts injects row components and calls to avoid circular imports.
 * Add only a window refocus listener while waiting. Remove on completion, cancellation or page exit via stopWizard.
 */
import { channelOrigin, tunnelOfAddress, type RemoteStatus } from '../remote/shared.js';
import { confirmDialog, toast } from './modals.js';
import { node } from './util.js';
import { openTsServe, rereadTsServe, tsServeAddress, tsServePhase, tsSuggestedPort } from './remote-tailscale-serve.js';
import { isTsHumanPhase, runTsHumanStep, stopTsWait, tsGeneration, tsHumanBox, tsWaitKey, type TsStepContext } from './remote-tailscale-steps.js';
import { sshSupported } from './remote-ssh-connect.js';
import { sshKeysCard, sshKeysKey, ensureSshKeysRead } from './remote-ssh-keys.js';
import { humanStepBox } from './remote-human-step.js';
import {
  cancelCloudflareWait, cloudflareAddress, cloudflareCanCancel, cloudflareKey, cloudflareNow, cloudflareOptionRows, cloudflareReset, cloudflareRetryLabel, cloudflareStepDefs, cloudflareStepExtra,
  cloudflareSupported, ensureCloudflareRead, runCloudflare, stopCloudflare, type CloudflareDeps,
} from './remote-cloudflare.js';
import { t } from '../shared/i18n/remote.js';

/** CloudflareDeps supplies status, cvSection, run, Cloudflare route persistence and SshKeysDeps for SSH device keys. */
export interface WizardDeps extends CloudflareDeps {
  /** Save the same-router SSH tunnel via existing route persistence without prompting. Return true on success. */
  saveSshRoute(): Promise<boolean>;
  /** Existing pairing code, QR and copy link area, null without a code. */
  pairPanel(value: RemoteStatus): HTMLElement | null;
}

type Path = 'tailscale' | 'ssh' | 'cloudflare';
type StepState = 'done' | 'now' | 'blocked' | 'todo';
interface SshStatus {
  state: 'on' | 'off' | 'missing' | 'unknown'; listening: boolean; platform: string;
  /** Evaluate only for listening Windows servers, otherwise null. Older backends may omit it. */
  firewall?: 'ok' | 'blocked' | 'unknown' | null;
  blockedProfiles?: string[];
}
interface EnableResult { code: 'opened-settings' | 'done' | 'cancelled' | 'unavailable' | 'failed'; exitCode: number | null; command?: string }
/** extra holds external action guidance inside the step description. */
interface Step { id: string; label: string; state: StepState; note: string; extra?: HTMLElement }
type StepRow = [id: string, label: string, done: boolean];

let path: Path = 'tailscale';
/** Track manual selection. Until then prefer the active saved Cloudflare or SSH route. */
let pathChosen = false;
let running = false;
let waitingOs = false;
/** command supplies a single Linux command to paste if automatic startup fails. */
let blocked: { step: string; reason: string; command?: string } | null = null;
let sshStatus: SshStatus | null = null;
let readRequested = false;
let waitCancel: ((focused: boolean) => void) | null = null;
let deps: WizardDeps | null = null;

/** Values included in the render key. */
export const wizardKey = (): string => JSON.stringify([path, automatic, running, waitingOs, blocked, sshStatus, tsServePhase(), tsWaitKey(), sshSupported() ? sshKeysKey() : null, cloudflareKey()]);

/** Only when remote settings are visible, initially read SSH server and device keys, fetch Cloudflare state and subscribe. stopWizard unsubscribes. */
export function ensureWizardReads(next: WizardDeps): void {
  deps = next;
  ensureCloudflareRead(next);
  if (readRequested || !sshSupported()) return;
  readRequested = true;
  void Promise.resolve().then(async () => { await readSsh(); next.rerender(true); });
  ensureSshKeysRead(next);
}

/** Release pending waits and remove listeners on page exit. */
/** Closing or leaving settings releases current waits and prevents in-flight status reads from starting another. */
let stopRequested = false;
export function stopWizard(): void { automatic = false; stopRequested = true; waitCancel?.(false); stopCloudflare(); stopTsWait(); }

// ---------------------------------------------------------------------------
// Automatically generate a pairing code (QR) on opening setup
// Check once per opening. Never regenerate automatically while open. After ten minutes users request a new code.
// ---------------------------------------------------------------------------

let autoPairPending = false;
let autoPairRunning = false;

/** Generate only with remote access enabled, a usable phone address and no live code. Reuse live codes. */
export function autoPairNeeded(value: RemoteStatus, usableAddresses: number): boolean {
  if (value.state !== 'on' || value.blocked || value.controlLocked || usableAddresses < 1) return false;
  return !value.pairing || Boolean(value.pairing.ended);
}

/** On setup opening check once when the next status arrives. */
export function armAutoPair(): void { autoPairPending = true; }
/** Cancel pending evaluation when setup closes or navigation leaves it. */
export function disarmAutoPair(): void { autoPairPending = false; }

/** If open and unchecked, wait for status then evaluate once and call make if needed. */
export async function runAutoPair(value: RemoteStatus | null, usableAddresses: number, make: () => Promise<unknown>): Promise<void> {
  if (!autoPairPending || autoPairRunning || !value) return;
  autoPairPending = false;
  if (!autoPairNeeded(value, usableAddresses)) return;
  autoPairRunning = true;
  // If another remote operation prevented generation (run returned null), retry evaluation on the next status render.
  try { if ((await make()) === null) autoPairPending = true; } finally { autoPairRunning = false; }
}

async function readSsh(): Promise<void> {
  try { sshStatus = await window.lair.remote.ssh({ kind: 'status' }) as SshStatus; } catch { sshStatus = null; }
}

/** Wait for window refocus or cancellation. Always remove the listener afterward. */
function waitForFocus(): Promise<boolean> {
  return new Promise(resolve => {
    const onFocus = () => finish(true);
    const finish = (focused: boolean) => { window.removeEventListener('focus', onFocus); waitCancel = null; resolve(focused); };
    waitCancel = finish;
    window.addEventListener('focus', onFocus);
  });
}

function block(step: string, reason: string, command?: string): false { blocked = { step, reason, ...(command ? { command } : {}) }; return false; }

const sshOn = (): boolean => sshStatus?.state === 'on' || (sshStatus?.state === 'unknown' && sshStatus.listening);
/** Enabled and allowed by firewall. Treat absent firewall fields on older backends as allowed. */
const sshReady = (): boolean => sshOn() && sshStatus?.firewall !== 'blocked';

/** Join blocked current network types in readable form. Default empty lists to public networks. */
function blockedNetworks(): string {
  const kinds = sshStatus?.blockedProfiles?.length ? sshStatus.blockedProfiles : ['public'];
  return kinds.map(kind => kind === 'private' ? t('remote.wizard.net.private') : kind === 'domain' ? t('remote.wizard.net.domain') : t('remote.wizard.net.public')).join(', ');
}

/** Return true for a running server allowed by firewall. Otherwise record firewall blockage and return false. */
function sshFirewallPassed(): boolean {
  return sshStatus?.firewall === 'blocked' ? block('server', t('remote.wizard.block.sshFirewall', { networks: blockedNetworks() })) : true;
}

/** SSH server step succeeds when running and allowed by firewall. Record blockers and return false if blocked. */
async function ensureSshServer(): Promise<boolean> {
  await readSsh();
  if (sshOn()) return sshFirewallPassed();
  if (!sshStatus || sshStatus.state === 'unknown') return block('server', t('remote.wizard.block.sshUnknown'));
  let result: EnableResult;
  try { result = await window.lair.remote.ssh({ kind: 'enable' }) as EnableResult; } catch { return block('server', t('remote.wizard.block.sshFailed')); }
  if (result.code === 'cancelled') return block('server', t('remote.wizard.block.sshCancelled'), result.command);
  if (result.code === 'unavailable') return block('server', t('remote.wizard.block.sshUnavailable'), result.command);
  if (result.code === 'failed') return block('server', t('remote.wizard.block.sshFailed'), result.command);
  if (result.code === 'opened-settings') {
    // Recheck Remote Login after returning from Sharing settings. Keep waiting if still off.
    waitingOs = true; stopRequested = false; deps?.rerender(true);
    let focused = true;
    while (focused) {
      if (stopRequested) { focused = false; break; }
      focused = await waitForFocus();
      if (!focused) break;
      await readSsh();
      if (sshOn()) break;
    }
    waitingOs = false;
    return focused ? sshFirewallPassed() : block('server', t('remote.wizard.block.sshCancelled'));
  }
  await readSsh();
  return sshOn() ? sshFirewallPassed() : block('server', t('remote.wizard.block.sshNotOn'));
}

const sshRouteSaved = (value: RemoteStatus): boolean => value.settings.cloudflare.enabled && value.settings.cloudflare.via === 'ssh';
const linkReady = (value: RemoteStatus): boolean => Boolean(value.pairing && !value.pairing.ended);

async function ensureLink(): Promise<boolean> {
  if (!deps) return false;
  const value = deps.status();
  if (value && linkReady(value) && linkUsable(value)) return true;
  const preferredAddress = path === 'ssh' ? null : wizardAddress(path)
    ?? value?.settings.addresses.find(address => tunnelOfAddress(address) === path);
  const result = await deps.run({ kind: 'host', request: { op: 'pairing-code', preferredAddress } });
  const after = deps.status();
  // Even a generated link is incomplete without a route address (u=) the connecting client can use.
  return result && (!after || linkUsable(after)) ? true : block('link', t('remote.wizard.block.link'));
}

async function runSsh(): Promise<void> {
  const d = deps;
  if (!d) return;
  if (!(await ensureSshServer())) return;
  let value = d.status();
  if (!value) return;
  if (value.state === 'off' && !(await d.run({ kind: 'enable' }))) { block('door', t('remote.wizard.block.door')); return; }
  value = d.status();
  if (value && !sshRouteSaved(value) && !(await d.saveSshRoute())) { block('door', t('remote.wizard.block.door')); return; }
  await ensureLink();
}

/** Map listener setup phase codes to blockers when the flow ends without opening. */
function tailscaleReason(phase: ReturnType<typeof tsServePhase>): string {
  switch (phase) {
    case 'missing': return t('remote.wizard.ts.missing');
    case 'stopped': return t('remote.wizard.ts.stopped');
    case 'needs-login': return t('remote.wizard.ts.needsLogin');
    case 'conflict': return t('remote.wizard.ts.conflict');
    case 'needs-machine-auth': return t('remote.wizard.ts.needsMachineAuth');
    case 'needs-approval': return t('remote.wizard.ts.needsApproval');
    case 'denied': return t('remote.wizard.ts.denied');
    case 'ready': return t('remote.wizard.ts.notOpened');
    default: return t('remote.wizard.ts.error');
  }
}

async function runTailscale(initial?: ReturnType<typeof tsServePhase>): Promise<void> {
  const d = deps;
  if (!d) return;
  const value = d.status();
  if (!value) return;
  // Stopping the wizard, including closing settings, increments generation. Check after every async reply to prevent further login, remote activation or code generation.
  const gen = tsGeneration();
  if (!value.settings.tailscale.enabled && !(await d.run({ kind: 'save-settings', settings: { tailscale: { enabled: true } } }))) { block('ts-on', t('remote.wizard.block.tsOn')); return; }
  if (gen !== tsGeneration()) return;
  // Refresh on every start and retry to avoid stale blockers.
  let phase = initial === undefined || !value.settings.tailscale.enabled ? await rereadTsServe() : initial;
  if (gen !== tsGeneration()) return;
  if (phase !== 'on') {
    // For installation, disabled state, login or device approval, expand inline instructions and wait until detected before resuming.
    if (isTsHumanPhase(phase)) {
      const outcome = await runTsHumanStep(tsContext(), phase, { openNow: phase !== 'missing', recheck: () => { void start(); } });
      if (outcome.end !== 'settled') {
        block('ts-open', outcome.end === 'hint' ? t('remote.wizard.ts.denied') : outcome.end === 'cancelled' ? t('remote.wizard.ts.waitCancelled') : outcome.end === 'expired' ? t('remote.wizard.ts.waitExpired') : t('remote.wizard.ts.upFailed'));
        return;
      }
      phase = await rereadTsServe();
      if (gen !== tsGeneration()) return;
    }
    // Confirm before serve. If approval is required open the approval page immediately and wait for approval before continuing.
    if (phase === 'ready' || phase === 'needs-approval') phase = await openTsServe({ recheck: () => { void start(); } }, 'wizard');
    if (gen !== tsGeneration()) return;
    if (phase !== 'on') { block('ts-open', tailscaleReason(phase)); return; }
  }
  await enableDoorThenLink(gen);
}

/** Like SSH and Cloudflare, enable remote access before generating a code because disabled access rejects generation. Do nothing if stopped. */
async function enableDoorThenLink(gen: number): Promise<void> {
  const d = deps;
  if (!d || gen !== tsGeneration()) return;
  if (d.status()?.state === 'off' && !(await d.run({ kind: 'enable' }))) { block('link', t('remote.wizard.block.door')); return; }
  if (gen !== tsGeneration()) return;
  await ensureLink();
}

function tsContext(): TsStepContext {
  return { owner: 'wizard', host: action => window.lair.remote.host(action), rerender: () => deps?.rerender() };
}

/** On conflict use the suggested alternate port only on explicit click. Confirmation shows port and address. */
async function runTailscaleOnPort(port: number): Promise<void> {
  if (!deps || running || deps.busy() || deps.locked()) return;
  const d = deps;
  running = true; blocked = null; d.rerender(true);
  try {
    const gen = tsGeneration();
    const phase = await openTsServe({ servePort: port, recheck: () => { void start(); } }, 'wizard');
    if (gen !== tsGeneration()) return;
    if (phase !== 'on') { block('ts-open', tailscaleReason(phase)); return; }
    await enableDoorThenLink(gen);
  } finally { running = false; d.rerender(true); }
}

/** Inline button slot for opening on the specified port. */
function suggestedPortBox(port: number): HTMLElement {
  const actions = node('div', 'rs-actions rs-wiz-actions');
  actions.id = 'remote-wizard-ts-port';
  const open = node('button', 'btn btn-primary', t('remote.tsServe.openOnPort', { port }));
  open.type = 'button';
  open.dataset.role = 'wizard-ts-port';
  open.disabled = running || Boolean(deps?.locked());
  open.addEventListener('click', () => { void runTailscaleOnPort(port); });
  actions.append(open);
  return actions;
}

/** After confirmation and administrator approval extend firewall rules to this network. Classify solely by result code. */
async function allowSshNetwork(): Promise<void> {
  if (!deps || running || deps.busy() || deps.locked()) return;
  const d = deps;
  const ok = await confirmDialog({
    title: t('remote.wizard.firewall.confirmTitle'),
    body: t('remote.wizard.firewall.confirmBody', { networks: blockedNetworks() }),
    confirmLabel: t('remote.wizard.firewall.allow'),
  });
  if (!ok || running) return;
  running = true; d.rerender(true);
  try {
    let code: string;
    try { code = ((await window.lair.remote.ssh({ kind: 'allow-network' })) as { code: string }).code; } catch { code = 'failed'; }
    await readSsh();
    if (sshReady()) { blocked = null; toast(t('remote.wizard.firewall.allowed'), 3000); }
    else if (code === 'cancelled') toast(t('remote.wizard.firewall.cancelled'), 3000);
    else toast(t('remote.wizard.firewall.failed'), 3000);
  } finally { running = false; d.rerender(true); }
}

/** Inline firewall guidance for switching to private networking, allowing this network and rechecking. */
function sshFirewallBox(): HTMLElement {
  const holder = node('div', 'rs-wiz-firewall');
  holder.append(node('p', 'sp-desc lair-wrap', t('remote.wizard.firewall.private')));
  const actions = node('div', 'rs-actions rs-wiz-actions');
  actions.id = 'remote-wizard-ssh-firewall';
  const allow = node('button', 'btn btn-primary', t('remote.wizard.firewall.allow'));
  allow.type = 'button';
  allow.dataset.role = 'wizard-ssh-allow-network';
  allow.disabled = running || Boolean(deps?.locked());
  allow.addEventListener('click', () => { void allowSshNetwork(); });
  const recheck = node('button', 'btn btn-ghost', t('remote.wizard.firewall.recheck'));
  recheck.type = 'button';
  recheck.dataset.role = 'wizard-ssh-firewall-recheck';
  recheck.disabled = running || Boolean(deps?.locked());
  recheck.addEventListener('click', () => { void recheckSsh(); });
  actions.append(allow, recheck);
  holder.append(actions);
  return holder;
}

/** Start retries at the blocker, skipping completed steps based on live state. */
let automatic = false;
export function inlineWizard(): boolean { return automatic && (running || !!blocked); }

export async function chooseInviteRoute(next: WizardDeps): Promise<boolean> {
  if (running || next.busy() || next.locked()) return false;
  deps = next;
  automatic = pathChosen = running = true;
  stopRequested = false;
  blocked = null;
  const generation = tsGeneration();
  next.rerender();
  let phase: ReturnType<typeof tsServePhase> | undefined;
  try {
    phase = await rereadTsServe();
    if (stopRequested || generation !== tsGeneration()) return false;
    if (phase === 'on' || phase === 'ready' || phase === 'needs-approval') path = 'tailscale';
    else {
      if (sshSupported()) await readSsh();
      if (stopRequested || generation !== tsGeneration()) return false;
      const existing = next.status()?.settings.cloudflare;
      path = sshSupported() && sshReady() && !(existing?.enabled && existing.via !== 'ssh')
        ? 'ssh' : cloudflareSupported() ? 'cloudflare' : 'tailscale';
    }
  } finally {
    running = false;
    if (phase === undefined || stopRequested || generation !== tsGeneration()) next.rerender(true);
  }
  await start(phase);
  const pairing = next.status()?.pairing;
  return !!pairing?.link && !pairing.ended && !blocked && !stopRequested;
}

async function start(initial?: ReturnType<typeof tsServePhase>): Promise<void> {
  if (!deps || running || deps.busy() || deps.locked()) return;
  const d = deps;
  running = true; blocked = null; d.rerender();
  try { await (path === 'ssh' ? runSsh() : path === 'cloudflare' ? runCloudflare(d, { block, ensureLink }) : runTailscale(initial)); }
  finally { running = false; waitingOs = false; d.rerender(); }
}

/** Show guidance while enabling Remote Login in macOS Sharing. Recheck on refocus. */
function sshHumanBox(): HTMLElement {
  return humanStepBox({ now: t('remote.wizard.sshHuman.now'), why: t('remote.wizard.sshHuman.why'), auto: t('remote.wizard.sshHuman.auto') },
    [{ label: t('remote.human.quit'), role: 'wizard-cancel', onClick: () => waitCancel?.(false) }], 'remote-wizard-ssh-human');
}

/** Most recently verified origin for this route or null if unknown. SSH uses no u= address. */
function wizardAddress(route: Path): string | null {
  const address = route === 'tailscale' ? tsServeAddress() : route === 'cloudflare' ? cloudflareAddress() : null;
  return address ? channelOrigin(address) : null;
}

// Apps receiving QR or link prefer SSH entries, otherwise register the first address.
function linkUsable(value: RemoteStatus): boolean {
  if (!value.pairing || value.pairing.ended) return false;
  const link = value.pairing.link;
  const query = new URLSearchParams(link.slice(link.indexOf('?') + 1));
  if (path === 'ssh') return query.has('s');
  const first = query.get('u');
  const known = wizardAddress(path);
  return !query.has('s') && !!first && (known ? first === known : tunnelOfAddress(first) === path);
}

function stepsOf(value: RemoteStatus): Step[] {
  const link: StepRow = ['link', t('remote.wizard.step.link'), linkReady(value) && linkUsable(value)];
  const done: StepRow[] = path === 'ssh'
    ? [['server', t('remote.wizard.ssh.server'), sshReady()],
      ['door', t('remote.wizard.ssh.door'), value.state !== 'off' && sshRouteSaved(value)],
      link]
    : path === 'cloudflare'
      ? [...cloudflareStepDefs(value).map((def): StepRow => [def.id, def.label, def.done]), link]
      : [['ts-on', t('remote.wizard.ts.on'), value.settings.tailscale.enabled],
        ['ts-open', t('remote.wizard.ts.open'), tsServePhase() === 'on'],
        link];
  let current = -1;
  const steps = done.map(([id, label, finished], index): Step => {
    if (finished) return { id, label, state: 'done', note: '' };
    if (current < 0) current = index; // Include blocked steps when finding the first incomplete step.
    if (blocked?.step === id) return { id, label, state: 'blocked', note: blocked.reason };
    return { id, label, state: 'todo', note: '' };
  });
  if (running && current >= 0) {
    const step = steps[current]!;
    step.state = 'now';
    if (path === 'cloudflare') {
      const now = cloudflareNow(step.id);
      step.note = now.note;
      if (now.extra) step.extra = now.extra;
    } else if (waitingOs) step.extra = sshHumanBox();
    else step.note = step.id === 'server' ? t('remote.wizard.waitAdmin') : '';
  }
  if (path === 'cloudflare') {
    // Fields and buttons for blocked or active steps include name, domain and token storage guidance.
    for (const step of steps) {
      if (step.state !== 'blocked' && step.state !== 'now') continue;
      const extra = cloudflareStepExtra(step.id, running, () => { blocked = null; });
      if (extra) step.extra = extra;
    }
  }
  if (path === 'ssh') {
    // On server firewall blocks offer private network instructions, allowing this network and rechecking.
    const server = steps.find(step => step.id === 'server');
    if (server && server.state === 'blocked' && sshStatus?.firewall === 'blocked') server.extra = sshFirewallBox();
  }
  if (path === 'tailscale') {
    // Inline Tailscale setup shows user instructions while waiting or after ten-minute timeout, or an alternate port button on conflict.
    const open = steps.find(step => step.id === 'ts-open');
    if (open && open.state !== 'done') {
      const box = tsHumanBox('wizard');
      const port = tsSuggestedPort();
      if (box) open.extra = box;
      else if (open.state === 'blocked' && tsServePhase() === 'conflict' && port !== null) open.extra = suggestedPortBox(port);
    }
  }
  return steps;
}

function stateBadge(state: StepState): HTMLElement {
  const tone = state === 'done' ? 'ok' : state === 'now' ? 'info' : state === 'blocked' ? 'bad' : 'muted';
  const label = state === 'done' ? t('remote.wizard.state.done') : state === 'now' ? t('remote.wizard.state.now') : state === 'blocked' ? t('remote.wizard.state.blocked') : t('remote.wizard.state.todo');
  const element = node('span', `rs-badge is-${tone}`);
  const text = node('span', 'rs-badge-text', label);
  text.title = label;
  element.append(node('span', 'rs-badge-dot'), text);
  return element;
}

function picker(): HTMLElement {
  // Show Cloudflare only on desktop because web workspaces and remote windows lack the route.
  const paths: Path[] = ['tailscale', ...(sshSupported() ? ['ssh' as const] : []), ...(cloudflareSupported() ? ['cloudflare' as const] : [])];
  const group = node('div', 'sp-seg ux-seg rs-route-pick');
  group.id = 'remote-wizard-pick';
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', t('remote.wizard.pickAria'));
  const choose = (next: Path) => {
    if (running || next === path) return;
    path = next; pathChosen = true; blocked = null; cloudflareReset(); deps?.rerender(true);
    document.getElementById(`remote-wizard-pick-${next}`)?.focus({ preventScroll: true });
  };
  for (const id of paths) {
    const choice = node('button', `se-opt rs-route-opt${id === path ? ' active' : ''}`);
    choice.type = 'button';
    choice.id = `remote-wizard-pick-${id}`;
    choice.setAttribute('role', 'radio');
    choice.setAttribute('aria-checked', String(id === path));
    choice.tabIndex = id === path ? 0 : -1;
    choice.disabled = running;
    const head = node('span', 'rs-route-opt-head');
    head.append(node('span', 'rs-route-opt-title', id === 'ssh' ? t('remote.wizard.pickSsh') : id === 'cloudflare' ? t('remote.wizard.pickCloudflare') : t('remote.wizard.pickTailscale')));
    choice.append(head, node('span', 'rs-route-opt-desc', id === 'ssh' ? t('remote.wizard.pickSshDesc') : id === 'cloudflare' ? t('remote.wizard.pickCloudflareDesc') : t('remote.wizard.pickTailscaleDesc')));
    choice.addEventListener('click', () => choose(id));
    group.append(choice);
  }
  group.addEventListener('keydown', event => {
    const at = paths.indexOf(path);
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    choose(paths[(at + step + paths.length) % paths.length]!);
  });
  return group;
}

/** When automatic SSH startup fails offer a one-line command, copy and recheck after startup. */
function commandRow(command: string): HTMLElement {
  const holder = node('div', 'sp-row sp-stack');
  holder.id = 'row-remote-wizard-command';
  const box = node('div', 'rs-command');
  box.append(node('code', 'rs-command-text is-block', command));
  const actions = node('div', 'rs-actions rs-wiz-actions');
  const copy = node('button', 'btn btn-ghost', t('remote.wizard.cmd.copy'));
  copy.type = 'button';
  copy.dataset.role = 'wizard-command-copy';
  copy.addEventListener('click', () => { void window.lair.copyText(command).then(() => toast(t('remote.wizard.cmd.copied'), 2500)); });
  const recheck = node('button', 'btn btn-ghost', t('remote.wizard.cmd.recheck'));
  recheck.type = 'button';
  recheck.dataset.role = 'wizard-command-recheck';
  recheck.disabled = running;
  recheck.addEventListener('click', () => { void recheckSsh(); });
  actions.append(copy, recheck);
  holder.append(node('p', 'sp-desc lair-wrap', t('remote.wizard.cmd.label')), box, actions);
  return holder;
}

/** Recheck only SSH server status. If enabled clear the blocker so Start can resume. */
async function recheckSsh(): Promise<void> {
  if (running) return;
  await readSsh();
  if (sshReady()) blocked = null; else if (!sshOn()) toast(t('remote.wizard.cmd.stillOff'), 3000);
  deps?.rerender(true);
}

/** Wizard card atop connection route settings. */
export function wizardSection(next: WizardDeps): HTMLElement {
  deps = next;
  const d = next;
  const value = d.status();
  if (value && !pathChosen && !running) {
    const saved = value.settings.cloudflare;
    if (saved.enabled && saved.via === 'ssh' && sshSupported()) path = 'ssh';
    else if (saved.enabled && saved.via !== 'ssh' && cloudflareSupported()) path = 'cloudflare';
  }
  const rows: Node[] = [];
  const pick = node('div', 'sp-row sp-stack');
  pick.id = 'row-remote-wizard-pick';
  pick.append(picker());
  if (!inlineWizard()) rows.push(pick);
  if (path === 'cloudflare' && cloudflareSupported()) rows.push(...cloudflareOptionRows(d, running, () => { blocked = null; }, (step, reason) => { block(step, reason); }));
  if (value) {
    const steps = stepsOf(value);
    steps.forEach((step, index) => {
      if (inlineWizard() && step.state !== 'blocked' && step.state !== 'now') return;
      const desc: Node[] = [...(step.note ? [d.descText(step.note)] : []), ...(step.extra ? [step.extra] : [])];
      rows.push(d.cvRow(`row-remote-wizard-${step.id}`, `${index + 1}. ${step.label}`, desc, stateBadge(step.state)));
    });
    if (blocked?.command && blocked.step === 'server' && !sshOn()) rows.push(commandRow(blocked.command));
    const finished = steps.every(step => step.state === 'done');
    if (finished) {
      const above = value.state === 'on' && value.pairing && !value.pairing.ended;
      const panel = above ? node('div', 'sp-desc lair-wrap', t('remote.wizard.inviteAbove')) : d.pairPanel(value);
      if (panel) { const holder = node('div', 'sp-row rs-wiz-link'); holder.id = 'row-remote-wizard-pairing'; holder.append(panel); rows.push(holder); }
    } else {
      const side: HTMLElement[] = [];
      // Stop macOS Sharing waits inside their instructions. Cancel Cloudflare connection waits here. Login has its own stop control.
      if (path === 'cloudflare' && cloudflareCanCancel()) side.push(d.button(t('remote.wizard.cancelWait'), () => cancelCloudflareWait(), { role: 'wizard-cancel' }));
      // Show Start if late completion cleared the visible blocker even when its variable remains set.
      const shownBlocked = steps.some(step => step.state === 'blocked');
      const retryLabel = path === 'cloudflare' && shownBlocked ? cloudflareRetryLabel() : null;
      side.push(d.button(running ? t('remote.wizard.running') : shownBlocked ? (retryLabel ?? t('remote.wizard.retry')) : t('remote.wizard.start'), () => { void start(); },
        { primary: true, disabled: running || d.locked(), role: 'wizard-start' }));
      const actions = node('div', 'rs-actions rs-wiz-actions');
      actions.append(...side);
      const holder = node('div', 'sp-row');
      holder.id = 'row-remote-wizard-actions';
      holder.append(actions);
      rows.push(holder);
    }
  }
  return d.cvSection('cv-h-remote-wizard', t('remote.wizard.title'), node('p', 'cv-section-desc', t('remote.wizard.desc')), d.cvCard(...rows));
}

/** SSH device keys under details, null for other routes. */
export function sshKeysSection(next: WizardDeps, savedViaSsh: boolean): HTMLElement | null {
  if (!sshSupported() || !(path === 'ssh' || savedViaSsh)) return null;
  return next.cvSection('cv-h-remote-ssh-keys', t('remote.ssh.keys.section'), sshKeysCard(next));
}
