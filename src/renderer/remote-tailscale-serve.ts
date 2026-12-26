/**
 * Open via Tailscale row in remote connection route settings.
 * Read once into module state on first render. Update only from enable and disable results without querying on redraw.
 * remote-settings.ts supplies cvRow, descText, button and run to avoid circular imports.
 * Decide solely by phase and result codes. Display detail and hint only.
 * remote-tailscale-steps.ts handles guidance and waits for external installation, login, device approval and HTTPS authorization.
 */
import type { RemoteHostAction, RemoteHostResult, TailscaleServeState } from '../remote/shared.js';
import { registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { confirmDialog, toast } from './modals.js';
import { node } from './util.js';
import {
  cancelTsWait, openTsPage, reopenTsPage, runTsHumanStep, stopTsWait, tsGeneration, tsHumanBox, tsUpHint, tsWaitInfo, tsWaitKey, tsWaiting, waitTsHuman,
  type TsOwner, type TsStepContext,
} from './remote-tailscale-steps.js';
import { t } from '../shared/i18n/remote.js';

export const TS_SERVE_ROW_ID = 'row-remote-ts-serve';

export interface TsServeDeps {
  cvRow(id: string, title: string, desc: Node[], ...side: HTMLElement[]): HTMLElement;
  descText(text: string): HTMLElement;
  button(label: string, onClick: () => void, options?: { danger?: boolean; primary?: boolean; disabled?: boolean; role?: string }): HTMLButtonElement;
  /** remote-settings run manages busy state and refreshes. Return null if already busy. */
  run(action: RemoteHostAction): Promise<RemoteHostResult | null>;
  /** Read status only without locking via busy. */
  host(action: RemoteHostAction): Promise<RemoteHostResult>;
  rerender(force?: boolean): void;
  busy(): boolean;
  locked(): boolean;
}

let state: TailscaleServeState | null = null;
let requested = false;
let reading = false;
let confirming = false;
/** Block other row controls during confirmation, serve, approval wait and reopening. */
let flowing = false;
let deps: TsServeDeps | null = null;

/** Render key includes status, reading, opening flow, waiting dialog and presence of a command after denied activation. */
export const tsServeKey = (): string => JSON.stringify([state, reading, flowing, tsWaitKey(), tsUpHint()]);

/** Read once initially. Skip if already loaded or loading. */
export function ensureTsServeRead(next: TsServeDeps): void {
  deps = next;
  if (requested) return;
  requested = true;
  // Defer one turn to avoid nested rendering.
  void Promise.resolve().then(reread);
}

/** Share pending reads so stale values cannot block wizard retries. */
let readingNow: Promise<void> | null = null;

function reread(): Promise<void> {
  if (!deps) return Promise.resolve();
  if (readingNow) return readingNow;
  const d = deps;
  requested = true; reading = true; d.rerender();
  readingNow = (async () => {
    try {
      const result = await d.host({ kind: 'tailscale-serve-state' });
      if (result.tailscaleServe) state = result.tailscaleServe;
    } catch { /* Leave status unknown after read failure and direct users to reload. */ }
    finally { reading = false; readingNow = null; d.rerender(); }
  })();
  return readingNow;
}

/** Current inbound serving phase for the wizard, or null before a successful read. */
export const tsServePhase = (): TailscaleServeState['phase'] | null => state?.phase ?? null;

/** Current Tailscale address only when serving is on, otherwise null. Wizard uses it as the first link address. */
export const tsServeAddress = (): string | null => (state?.phase === 'on' && state.address ? state.address : null);

/** Lock shared and Tailscale listening port fields while serving is on. */
export const tsServeIsOn = (): boolean => state?.phase === 'on';

/** Suggested alternate port during conflict, shown as a wizard step button if available. */
export const tsSuggestedPort = (): number | null => state?.phase === 'conflict' && typeof state.suggestedPort === 'number' ? state.suggestedPort : null;

/** Refresh and return the phase for the wizard. */
export async function rereadTsServe(): Promise<TailscaleServeState['phase'] | null> { await reread(); return tsServePhase(); }

function ctxFor(d: TsServeDeps, owner: TsOwner): TsStepContext {
  return { owner, host: action => d.host(action), rerender: () => d.rerender() };
}

export interface OpenTsServeOptions {
  /** Recheck callback after approval waiting stops at ten minutes. The wizard restarts. Without a callback retry opening without confirmation. */
  recheck?: () => void;
  /** Port to open instead of default, suggested on conflict. */
  servePort?: number;
}

/**
 * Confirm then run tailscale serve. If authorization is needed open the approval page immediately without another click,
 * wait for approval and reopen once without confirmation. Return the final phase for the wizard.
 */
export async function openTsServe(options: OpenTsServeOptions = {}, owner: TsOwner = 'wizard'): Promise<TailscaleServeState['phase'] | null> {
  await openFlow(owner, options, false);
  return tsServePhase();
}

/** Build the address by replacing only the port even if already present. Omit port 443. */
function portAddress(value: TailscaleServeState, port: number): string {
  const base = value.address ?? '';
  try {
    const url = new URL(base);
    url.port = String(port);
    return url.origin;
  } catch { return base; }
}

async function openFlow(owner: TsOwner, options: OpenTsServeOptions, confirmed: boolean): Promise<void> {
  if (!deps || !state || confirming || flowing || deps.busy() || deps.locked()) return;
  const d = deps;
  const port = options.servePort;
  // Capture generation before the first async confirmation or open request. Stop if leaving, quitting or wizard cancellation advances it.
  const gen = tsGeneration();
  if (!confirmed) {
    confirming = true;
    let ok = false;
    try {
      ok = await confirmDialog(port
        ? { title: t('remote.tsServe.onPortTitle', { port }), body: t('remote.tsServe.onPortBody', { port, address: portAddress(state, port) }), confirmLabel: t('remote.tsServe.onConfirm') }
        : { title: t('remote.tsServe.onTitle'), body: t('remote.tsServe.onBody', { command: state.command, port: state.servePort ?? 443 }), confirmLabel: t('remote.tsServe.onConfirm') });
    } finally { confirming = false; }
    if (!ok || gen !== tsGeneration()) return;
  }
  const action: RemoteHostAction = port ? { kind: 'tailscale-serve', on: true, servePort: port } : { kind: 'tailscale-serve', on: true };
  flowing = true; d.rerender(true);
  try {
    const first = await d.run(action);
    if (first?.tailscaleServe) state = first.tailscaleServe;
    // After navigation or cancellation while awaiting a reply, skip browser launch, wait registration and further opening.
    if (gen !== tsGeneration()) return;
    if (first?.tailscaleServe && state?.phase === 'needs-approval') {
      // Open the approval page immediately without an extra click since the user initiated this locally.
      const approvalUrl = state.approvalUrl;
      const opened = await openTsPage(approvalUrl);
      if (gen !== tsGeneration()) return;
      const recheck = options.recheck ?? (() => { void openFlow(owner, options, true); });
      const outcome = await waitTsHuman(ctxFor(d, owner), { kind: 'approval', goal: 'approval', url: approvalUrl, opened, recheck });
      // Never auto-open after quitting or stopping. On confirmed approval open once without repeating initial confirmation.
      if (outcome.end === 'settled' && gen === tsGeneration()) {
        const second = await d.run(action);
        if (second?.tailscaleServe) state = second.tailscaleServe;
      }
    }
    if (state?.phase === 'on' && !state.detail) toast(t('remote.tsServe.opened'), 3500);
  } finally { flowing = false; d.rerender(true); }
}

/** When owned is false disclose the absence of an app opening record in confirmation and disable with force. */
async function turnOff(): Promise<void> {
  if (!deps || !state || confirming || flowing || deps.busy() || deps.locked()) return;
  const d = deps;
  const notOwned = state.owned === false;
  const command = state.offCommand;
  confirming = true;
  let ok = false;
  try {
    ok = await confirmDialog({ title: t('remote.tsServe.offTitle'), body: t(notOwned ? 'remote.tsServe.offBodyNotOwned' : 'remote.tsServe.offBody', { command, port: state.servePort ?? 443 }), confirmLabel: t('remote.tsServe.offConfirm'), danger: true });
  } finally { confirming = false; }
  if (!ok) return;
  const result = await d.run(notOwned ? { kind: 'tailscale-serve', on: false, force: true } : { kind: 'tailscale-serve', on: false });
  if (result?.tailscaleServe) {
    state = result.tailscaleServe;
    if (state.phase === 'ready') toast(t('remote.tsServe.closed'), 3500);
  }
  d.rerender(true);
}

/**
 * Manual actions (installation page, login, activation and admin console) show guidance and wait. Refresh on detection.
 * Do not continue opening from these buttons. The wizard continues steps started within its opening flow.
 */
async function startHuman(phase: 'missing' | 'stopped' | 'needs-login' | 'needs-machine-auth', openNow: boolean): Promise<void> {
  if (!deps || flowing || deps.busy() || deps.locked()) return;
  const d = deps;
  const gen = tsGeneration();
  const outcome = await runTsHumanStep(ctxFor(d, 'serve'), phase, { openNow, recheck: () => { void resumeHuman(); } });
  if (gen !== tsGeneration()) return;
  if (outcome.end === 'settled') { await reread(); return; }
  if (outcome.end === 'hint' || outcome.end === 'failed') d.rerender(true);
}

/** After ten minutes recheck dismisses guidance and refreshes. Resume waiting if installation or device approval is still pending. */
async function resumeHuman(): Promise<void> {
  stopTsWait('serve');
  const gen = tsGeneration();
  await reread();
  if (gen !== tsGeneration()) return;
  const phase = state?.phase ?? null;
  if (phase === 'missing' || phase === 'needs-machine-auth') await startHuman(phase, false);
}

function copy(text: string): void {
  void window.lair.copyText(text).then(() => toast(t('remote.tsServe.commandCopied'), 2500));
}

function commandBox(d: TsServeDeps, text: string): HTMLElement {
  const box = node('div', 'rs-command');
  box.append(node('code', 'rs-command-text', text), d.button(t('remote.tsServe.copyCommand'), () => copy(text), { role: 'ts-serve-copy' }));
  return box;
}

/** Current copyable command or null when inapplicable (missing installation, disabled, login required or error). */
function copyTarget(value: TailscaleServeState): string | null {
  switch (value.phase) {
    case 'ready': case 'conflict': case 'needs-approval': return value.command;
    case 'on': return value.offCommand;
    case 'denied': return value.hint ?? value.command;
    default: return null;
  }
}

function describe(d: TsServeDeps, value: TailscaleServeState): { desc: Node[]; side: HTMLElement[] } {
  const locked = d.locked();
  const desc: Node[] = [];
  const side: HTMLElement[] = [];
  const address = value.address ?? '';
  const box = tsHumanBox('serve');
  // Lock row buttons during other waits such as the wizard or an active opening flow to avoid interruption.
  const hold = locked || flowing || (tsWaiting() && !box);
  switch (value.phase) {
    case 'missing':
      desc.push(d.descText(t('remote.tsServe.missing')));
      if (!box) side.push(d.button(t('remote.tsServe.download'), () => { void startHuman('missing', true); }, { primary: true, disabled: hold, role: 'ts-serve-download' }));
      break;
    case 'stopped':
      desc.push(d.descText(t('remote.tsServe.stopped')));
      if (!box) side.push(d.button(t('remote.tsServe.startTailscale'), () => { void startHuman('stopped', true); }, { primary: true, disabled: hold, role: 'ts-serve-start' }));
      break;
    case 'needs-login':
      desc.push(d.descText(t('remote.tsServe.needsLogin')));
      if (!box) side.push(d.button(t('remote.tsServe.signIn'), () => { void startHuman('needs-login', true); }, { primary: true, disabled: hold, role: 'ts-serve-login' }));
      break;
    case 'needs-machine-auth':
      desc.push(d.descText(t('remote.tsServe.needsMachineAuth')));
      if (!box) side.push(d.button(t('remote.tsServe.openAdmin'), () => { void startHuman('needs-machine-auth', true); }, { primary: true, disabled: hold, role: 'ts-serve-admin' }));
      break;
    case 'ready':
      desc.push(d.descText(address ? t('remote.tsServe.readyAddress', { address }) : t('remote.tsServe.ready')));
      side.push(d.button(t('remote.tsServe.turnOn'), () => { void openFlow('serve', {}, false); }, { primary: true, disabled: hold, role: 'ts-serve-on' }));
      break;
    case 'on':
      desc.push(d.descText(address ? t('remote.tsServe.on', { address }) : t('remote.tsServe.onNoAddress')));
      if (value.owned === false) desc.push(d.descText(t('remote.tsServe.notOwned')));
      if (value.detail) desc.push(d.descText(value.detail));
      side.push(d.button(t('remote.tsServe.turnOff'), () => { void turnOff(); }, { danger: true, disabled: hold, role: 'ts-serve-off' }));
      break;
    case 'conflict':
      desc.push(d.descText(t('remote.tsServe.conflict', { proxy: value.existingProxy ?? '', port: value.servePort ?? 443 })), commandBox(d, value.command));
      if (typeof value.suggestedPort === 'number') {
        const port = value.suggestedPort;
        side.push(d.button(t('remote.tsServe.openOnPort', { port }), () => { void openFlow('serve', { servePort: port }, false); }, { primary: true, disabled: hold, role: 'ts-serve-port' }));
      }
      break;
    case 'needs-approval':
      desc.push(d.descText(t('remote.tsServe.needsApproval')));
      if (!box) {
        if (value.approvalUrl) side.push(d.button(t('remote.tsServe.openApproval'), () => { void openTsPage(value.approvalUrl); }, { role: 'ts-serve-approval' }));
        side.push(d.button(t('remote.tsServe.reopen'), () => { void openFlow('serve', {}, false); }, { primary: true, disabled: hold, role: 'ts-serve-on' }));
      }
      break;
    case 'denied':
      desc.push(d.descText(value.hint ? t('remote.tsServe.denied') : t('remote.tsServe.deniedNoHint')));
      if (value.hint) desc.push(commandBox(d, value.hint));
      break;
    case 'error':
      desc.push(d.descText(value.detail ? `${t('remote.tsServe.error')}\n${value.detail}` : t('remote.tsServe.error')));
      break;
  }
  // After permission denial offer the activation command for copying without executing it.
  const hint = tsUpHint();
  if (hint && !box && (value.phase === 'stopped' || value.phase === 'needs-login')) desc.push(d.descText(t('remote.tsServe.denied')), commandBox(d, hint));
  if (box) desc.push(box);
  return { desc, side };
}

/** Build a row with a phase-specific primary action and small status reload button at right. */
export function tsServeRow(next: TsServeDeps): HTMLElement {
  deps = next;
  const d = next;
  const body = state ? describe(d, state) : { desc: [d.descText(reading ? t('remote.tsServe.reading') : t('remote.tsServe.unknown'))], side: [] as HTMLElement[] };
  const refresh = d.button(t('remote.tsServe.reread'), () => { void reread(); }, { disabled: reading, role: 'ts-serve-reread' });
  const below = body.desc.filter((part): part is HTMLDivElement => part instanceof HTMLDivElement);
  const row = d.cvRow(TS_SERVE_ROW_ID, t('remote.tsServe.title'), body.desc.filter(part => !(part instanceof HTMLDivElement)), ...body.side, refresh);
  for (const part of below) {
    part.classList.add('cv-below');
    row.append(part);
  }
  return row;
}

/** Build context actions synchronously and cheaply using only currently visible row actions. */
function menuGroups(): MenuGroup[] | null {
  const d = deps;
  if (!d) return null;
  const wait = d.busy() || reading || confirming || flowing ? { disabled: t('remote.dev.savingWait') } : {};
  const lock = d.locked() ? { disabled: t('remote.dev.screenLockedPerm') } : wait;
  const items: MenuItem[] = [];
  const info = tsWaitInfo('serve');
  if (info) {
    // While waiting offer reopening the current step page and quitting.
    if (!info.expired && info.reopenLabel) items.push({ label: info.reopenLabel, run: () => reopenTsPage('serve') });
    items.push({ label: t('remote.human.quit'), run: () => cancelTsWait('serve') });
  } else if (state) {
    const other = tsWaiting() ? { disabled: t('remote.dev.savingWait') } : lock;
    switch (state.phase) {
      case 'missing': items.push({ label: t('remote.tsServe.download'), ...other, run: () => { void startHuman('missing', true); } }); break;
      case 'stopped': items.push({ label: t('remote.tsServe.startTailscale'), ...other, run: () => { void startHuman('stopped', true); } }); break;
      case 'needs-login': items.push({ label: t('remote.tsServe.signIn'), ...other, run: () => { void startHuman('needs-login', true); } }); break;
      case 'needs-machine-auth': items.push({ label: t('remote.tsServe.openAdmin'), ...other, run: () => { void startHuman('needs-machine-auth', true); } }); break;
      case 'ready': items.push({ label: t('remote.tsServe.turnOn'), ...other, run: () => { void openFlow('serve', {}, false); } }); break;
      case 'needs-approval': items.push({ label: t('remote.tsServe.reopen'), ...other, run: () => { void openFlow('serve', {}, false); } }); break;
      case 'on': items.push({ label: t('remote.tsServe.turnOff'), danger: true, ...lock, run: () => { void turnOff(); } }); break;
      case 'conflict':
        if (typeof state.suggestedPort === 'number') {
          const port = state.suggestedPort;
          items.push({ label: t('remote.tsServe.openOnPort', { port }), ...other, run: () => { void openFlow('serve', { servePort: port }, false); } });
        }
        break;
      default: break;
    }
    const command = copyTarget(state);
    if (command) items.push({ label: t('remote.tsServe.copyCommand'), run: () => copy(command) });
  }
  items.push({ label: t('remote.tsServe.reread'), ...(reading ? { disabled: t('remote.dev.savingWait') } : {}), run: () => { void reread(); } });
  return [items];
}

/** Register the row menu and return cleanup that also releases pending schedules and focus listeners. */
export function registerTsServeMenu(): () => void {
  const unregister = registerContextMenu({ selector: `#${TS_SERVE_ROW_ID}`, longPress: true, build: () => menuGroups() });
  return () => { unregister(); stopTsWait(); };
}
