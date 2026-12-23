/**
 * Manual Tailscale steps and waiting
 * Guide users through external installation, login, device approval, starting Tailscale and HTTPS approval and detect completion.
 * Allow one wait at a time. Read {kind:'tailscale-serve-state'} once and schedule another five seconds after completion without setInterval or overlap.
 * Read immediately on focus return. Assign each wait a job ID and release timers and focus listeners on cancellation, view exit or ten-minute timeout.
 * Discard late replies with mismatched IDs. Never open anything automatically after cancellation.
 * Use only phase and result codes for decisions. Use login and approval URLs only for opening pages via buttons. Keep them out of display text, toasts and logs.
 * The caller supplies requests and rendering to avoid circular imports.
 */
import type { RemoteHostAction, RemoteHostResult, TailscaleServePhase, TailscaleServeState } from '../remote/shared.js';
import { toast } from './modals.js';
import { messageOf } from './util.js';
import { humanStepBox, type HumanStepButton } from './remote-human-step.js';
import { t } from '../shared/i18n/remote.js';

export const TS_DOWNLOAD_URL = 'https://tailscale.com/download';
export const TS_ADMIN_MACHINES_URL = 'https://login.tailscale.com/admin/machines';

/** Delay from read completion to the next read. */
const POLL_MS = 5000;
/** Maximum wait. */
const LIMIT_MS = 10 * 60 * 1000;

/** Prompt location. Starting a wait elsewhere cancels the previous one because only one can run. */
export type TsOwner = 'serve' | 'wizard' | 'connect' | 'again';
/** Prompt kinds cover HTTPS approval, login, admin console device approval, enabling via Tailscale and installation. */
export type TsHumanKind = 'approval' | 'login' | 'machine-auth' | 'app' | 'missing';
/** Wait for HTTPS Serve approval in approval mode or usable Tailscale in running mode. */
export type TsGoal = 'approval' | 'running';
export type TsWaitEnd = 'settled' | 'cancelled' | 'expired';

export interface TsStepContext {
  owner: TsOwner;
  host(action: RemoteHostAction): Promise<RemoteHostResult>;
  /** Request row redraw on prompt or wait changes. Include tsWaitKey in the render key. */
  rerender(): void;
}

interface Wait {
  job: number;
  owner: TsOwner;
  ctx: TsStepContext;
  kind: TsHumanKind;
  goal: TsGoal;
  /** Page opened by the reopen button. Use login and approval URLs only for button navigation. */
  url: string | null;
  /** Whether the app already opened the page determines whether to continue there or open it first. */
  opened: boolean;
  /** Advance on each manual step change so previous page results cannot set opened for the next step. */
  step: number;
  expired: boolean;
  reading: boolean;
  deadline: number;
  timer: ReturnType<typeof setTimeout> | null;
  onFocus: (() => void) | null;
  /** Callback for rechecking after ten minutes. */
  recheck: () => void;
  /** quiet skips redraw on view exit. */
  finish: (end: TsWaitEnd, state: TailscaleServeState | null, quiet?: boolean) => void;
}

let wait: Wait | null = null;
let jobCounter = 0;
/** Manual command after permission denial when enabling (hint from denied tailscale-up). */
let upHint: string | null = null;

/**
 * Capture the flow generation before the first asynchronous request for user-initiated login, enabling, opening, port opening or client checks.
 * Recheck after replies before browser launch, wait registration or continuation. Leaving, canceling or stopping the wizard advances it.
 */
let generation = 0;
export const tsGeneration = (): number => generation;

export const tsUpHint = (): string | null => upHint;
/** Detect active or timed-out waits anywhere so another location cannot interrupt them with a new wait. */
export const tsWaiting = (): boolean => wait !== null;

/** Open login, approval or download pages in the default browser over HTTPS only. Return true only on success, false for invalid URLs or launch failure. Notify on failure. */
export async function openTsPage(url: string | null): Promise<boolean> {
  if (!url || !/^https:\/\//i.test(url)) return false;
  try {
    await window.lair.terminal.openLink(url);
    return true;
  } catch (reason) {
    toast(t('remote.tsServe.openFailed', { reason: messageOf(reason) }), 6000);
    return false;
  }
}

/** Phases needing user action include installation, stopped, login and device approval. */
export function isTsHumanPhase(phase: TailscaleServePhase | null): phase is 'missing' | 'stopped' | 'needs-login' | 'needs-machine-auth' {
  return phase === 'missing' || phase === 'stopped' || phase === 'needs-login' || phase === 'needs-machine-auth';
}

/** Check for a .ts.net suffix on the connecting side. */
export function isTsNetAddress(address: string): boolean {
  try { return new URL(address).hostname.toLowerCase().endsWith('.ts.net'); } catch { return false; }
}

/** Include only wait type and completion in the render key. Exclude URLs. */
/** Current manual step at this location or null. Used to identify pending approval in the checklist. */
export const tsWaitKindOf = (owner: TsOwner): TsHumanKind | null => (wait && wait.owner === owner ? wait.kind : null);

export const tsWaitKey = (): string => wait ? `${wait.job}:${wait.owner}:${wait.kind}:${wait.expired ? 'x' : 'w'}:${wait.opened ? 'o' : 'c'}` : '';

function clearTimer(w: Wait): void {
  if (w.timer !== null) { clearTimeout(w.timer); w.timer = null; }
}

/** Release timers and focus listeners idempotently. */
function release(w: Wait): void {
  clearTimer(w);
  if (w.onFocus) { window.removeEventListener('focus', w.onFocus); w.onFocus = null; }
}

const isCurrent = (w: Wait): boolean => wait !== null && wait.job === w.job;

function kindOfPhase(phase: TailscaleServePhase): TsHumanKind | null {
  switch (phase) {
    case 'needs-login': return 'login';
    case 'needs-machine-auth': return 'machine-auth';
    case 'missing': return 'missing';
    default: return null;
  }
}

/** Whether this wait's goal has been met. */
function settledBy(w: Wait, state: TailscaleServeState): boolean {
  if (w.goal === 'approval') return state.httpsAllowed === true || state.phase === 'on';
  return state.phase === 'ready' || state.phase === 'on' || state.phase === 'conflict' || state.phase === 'needs-approval' || state.phase === 'denied';
}

function schedule(w: Wait): void {
  clearTimer(w);
  w.timer = setTimeout(() => { w.timer = null; void poll(w); }, POLL_MS);
}

/** Read once and schedule another only after completion. Skip overlapping calls during reads. */
async function poll(w: Wait): Promise<void> {
  if (!isCurrent(w) || w.reading) return;
  clearTimer(w);
  w.reading = true;
  let state: TailscaleServeState | null = null;
  try { state = (await w.ctx.host({ kind: 'tailscale-serve-state' })).tailscaleServe ?? null; } catch { state = null; }
  w.reading = false;
  // Discard late replies if canceled or superseded by another wait.
  if (!isCurrent(w)) return;
  if (state && settledBy(w, state)) { w.finish('settled', state); return; }
  if (state && w.goal === 'running') {
    // When the manual step changes while waiting, such as login to device approval, change only the prompt. Open nothing automatically.
    const next = kindOfPhase(state.phase);
    if (next && next !== w.kind) { w.kind = next; w.step += 1; w.opened = false; w.url = next === 'machine-auth' ? TS_ADMIN_MACHINES_URL : next === 'missing' ? TS_DOWNLOAD_URL : null; w.ctx.rerender(); }
  }
  if (Date.now() >= w.deadline) { w.expired = true; w.finish('expired', null); w.ctx.rerender(); return; }
  schedule(w);
}

/** End this wait. Retain the prompt with a recheck button only on expiration. */
function endWait(end: TsWaitEnd, state: TailscaleServeState | null, quiet = false): void {
  const w = wait;
  if (!w) return;
  w.finish(end, state, quiet);
}

export interface TsWaitSpec {
  kind: TsHumanKind;
  goal: TsGoal;
  url: string | null;
  /** True only if the app successfully opened the page. */
  opened: boolean;
  recheck: () => void;
}

/**
 * Show manual guidance and start waiting, canceling any previous wait.
 * Return settled with the latest state on success, cancelled on cancellation, exit or supersession, or expired after ten minutes with guidance retained.
 */
export function waitTsHuman(ctx: TsStepContext, spec: TsWaitSpec): Promise<{ end: TsWaitEnd; state: TailscaleServeState | null }> {
  endWait('cancelled', null);
  return new Promise(resolve => {
    const job = ++jobCounter;
    const w: Wait = {
      job, owner: ctx.owner, ctx, kind: spec.kind, goal: spec.goal, url: spec.url, opened: spec.opened, step: 0, expired: false, reading: false, deadline: Date.now() + LIMIT_MS,
      timer: null, onFocus: null, recheck: spec.recheck,
      finish: () => undefined,
    };
    w.finish = (end, state, quiet = false) => {
      release(w);
      if (end !== 'expired' && wait === w) wait = null;
      resolve({ end, state });
      if (end === 'cancelled' && !quiet) ctx.rerender();
    };
    w.onFocus = () => { if (isCurrent(w) && !w.reading && !w.expired) void poll(w); };
    window.addEventListener('focus', w.onFocus);
    wait = w;
    schedule(w);
    ctx.rerender();
  });
}

/** Cancel button clears the wait and prompt and redraws. */
export function cancelTsWait(owner?: TsOwner): void {
  generation += 1;
  const w = wait;
  if (!w || (owner && w.owner !== owner)) return;
  endWait('cancelled', null);
}

/** On view exit or closure release the wait without redrawing settings. */
export function stopTsWait(owner?: TsOwner): void {
  generation += 1;
  const w = wait;
  if (!w || (owner && w.owner !== owner)) return;
  endWait('cancelled', null, true);
}

export interface TsWaitInfo { kind: TsHumanKind; expired: boolean; reopenLabel: string }

const reopenLabelOf = (kind: TsHumanKind, opened: boolean): string => {
  switch (kind) {
    case 'approval': return opened ? t('remote.tsHuman.approval.reopen') : t('remote.tsHuman.approval.open');
    case 'login': return opened ? t('remote.tsHuman.login.reopen') : t('remote.tsHuman.login.open');
    case 'machine-auth': return t('remote.tsServe.openAdmin');
    case 'missing': return t('remote.tsServe.download');
    default: return '';
  }
};

/** Wait kind at this location for context menus. */
export function tsWaitInfo(owner: TsOwner): TsWaitInfo | null {
  const w = wait;
  if (!w || w.owner !== owner) return null;
  return { kind: w.kind, expired: w.expired, reopenLabel: reopenLabelOf(w.kind, w.opened) };
}

/** Reopen the step page. If the login URL is unknown retry enabling once to obtain a fresh one. */
export function reopenTsPage(owner: TsOwner): void {
  const w = wait;
  if (!w || w.owner !== owner || w.expired) return;
  if (w.kind === 'app') return;
  if (w.url) {
    const step = w.step;
    void openTsPage(w.url).then(opened => { if (opened && isCurrent(w) && w.step === step) { w.opened = true; w.ctx.rerender(); } });
    return;
  }
  if (w.kind === 'login') {
    const ctx = w.ctx;
    const gen = generation;
    const step = w.step;
    void ctx.host({ kind: 'tailscale-up' }).then(async result => {
      const url = result.tailscaleUp?.loginUrl ?? null;
      if (gen !== generation) return;
      if (wait && wait.job === w.job && w.step === step && url) {
        wait.url = url;
        const opened = await openTsPage(url);
        if (opened && gen === generation && isCurrent(w) && w.step === step) { w.opened = true; ctx.rerender(); }
      }
    }).catch(() => toast(t('remote.tsServe.upFailed'), 5000));
    return;
  }
  w.recheck();
}

/** Select guidance by kind and the first action by opened. Never include login or approval URLs in text. */
function boxText(kind: TsHumanKind, opened: boolean): { now: string; steps: string[]; why: string; auto: string } {
  switch (kind) {
    case 'approval':
      return { now: opened ? t('remote.tsHuman.approval.now') : t('remote.tsHuman.approval.nowClosed'),
        steps: [opened ? t('remote.tsHuman.approval.s1') : t('remote.tsHuman.approval.s1Closed'), t('remote.tsHuman.approval.s2'), t('remote.tsHuman.approval.s3'), t('remote.tsHuman.approval.s4')],
        why: t('remote.tsHuman.approval.why'), auto: t('remote.tsHuman.approval.auto') };
    case 'login':
      return { now: opened ? t('remote.tsHuman.login.now') : t('remote.tsHuman.login.nowClosed'),
        steps: [opened ? t('remote.tsHuman.login.s1') : t('remote.tsHuman.login.s1Closed'), t('remote.tsHuman.login.s2'), t('remote.tsHuman.login.s3')],
        why: t('remote.tsHuman.login.why'), auto: t('remote.tsHuman.login.auto') };
    case 'machine-auth':
      return { now: t('remote.tsHuman.machine.now'),
        steps: [opened ? t('remote.tsHuman.machine.s1') : t('remote.tsHuman.machine.s1Closed'), t('remote.tsHuman.machine.s2'), t('remote.tsHuman.machine.s3')],
        why: t('remote.tsHuman.machine.why'), auto: t('remote.tsHuman.machine.auto') };
    case 'app':
      // Use terminal instructions on Linux where menu bar or tray icons are often unavailable.
      return window.lair.platform === 'linux'
        ? { now: t('remote.tsHuman.app.nowLinux'), steps: [t('remote.tsHuman.app.s1Linux'), t('remote.tsHuman.app.s3')], why: t('remote.tsHuman.app.why'), auto: t('remote.tsHuman.app.auto') }
        : { now: t('remote.tsHuman.app.now'), steps: [t('remote.tsHuman.app.s1'), t('remote.tsHuman.app.s2'), t('remote.tsHuman.app.s3')],
          why: t('remote.tsHuman.app.why'), auto: t('remote.tsHuman.app.auto') };
    default:
      return { now: t('remote.tsHuman.missing.now'),
        steps: [opened ? t('remote.tsHuman.missing.s1') : t('remote.tsHuman.missing.s1Closed'), t('remote.tsHuman.missing.s2'), t('remote.tsHuman.missing.s3')],
        why: t('remote.tsHuman.missing.why'), auto: t('remote.tsHuman.missing.auto') };
  }
}

/** Manual prompt here or null unless waiting or stopped after ten minutes. */
export function tsHumanBox(owner: TsOwner): HTMLElement | null {
  const w = wait;
  if (!w || w.owner !== owner) return null;
  const id = `ts-human-${owner}`;
  const quit: HumanStepButton = { label: t('remote.human.quit'), role: 'ts-human-quit', onClick: () => cancelTsWait(owner) };
  if (w.expired) {
    return humanStepBox({ now: t('remote.tsHuman.expired.now'), auto: t('remote.tsHuman.expired.auto') },
      [{ label: t('remote.tsHuman.expired.recheck'), primary: true, role: 'ts-human-recheck', onClick: () => w.recheck() }, quit], id);
  }
  const buttons: HumanStepButton[] = [];
  if (w.kind !== 'app') buttons.push({ label: reopenLabelOf(w.kind, w.opened), role: 'ts-human-reopen', onClick: () => reopenTsPage(owner) });
  buttons.push(quit);
  return humanStepBox(boxText(w.kind, w.opened), buttons, id);
}

export type TsStepOutcome =
  | { end: 'settled'; state: TailscaleServeState | null }
  | { end: 'cancelled' | 'expired' | 'failed' }
  | { end: 'hint'; hint: string | null };

export interface TsStepOptions {
  /** Immediately open the step page (admin console or download) on start. */
  openNow: boolean;
  /** Callback for rechecking after ten minutes. */
  recheck: () => void;
}

/**
 * Start one manual step. Show installation for missing and admin console for needs-machine-auth. For stopped or needs-login run tailscale-up
 * and select guidance by result code. Open login URLs immediately without displaying them. Return the outcome when waiting ends.
 */
export async function runTsHumanStep(ctx: TsStepContext, phase: 'missing' | 'stopped' | 'needs-login' | 'needs-machine-auth', options: TsStepOptions): Promise<TsStepOutcome> {
  upHint = null;
  const gen = generation;
  const wait_ = async (kind: TsHumanKind, url: string | null, opened: boolean): Promise<TsStepOutcome> => {
    const result = await waitTsHuman(ctx, { kind, goal: 'running', url, opened, recheck: options.recheck });
    return result.end === 'settled' ? { end: 'settled', state: result.state } : { end: result.end };
  };
  // Set opened only on actual success so failure guidance points to the open-page button.
  if (phase === 'missing') {
    const opened = options.openNow ? await openTsPage(TS_DOWNLOAD_URL) : false;
    if (gen !== generation) return { end: 'cancelled' };
    return wait_('missing', TS_DOWNLOAD_URL, opened);
  }
  if (phase === 'needs-machine-auth') {
    const opened = options.openNow ? await openTsPage(TS_ADMIN_MACHINES_URL) : false;
    if (gen !== generation) return { end: 'cancelled' };
    return wait_('machine-auth', TS_ADMIN_MACHINES_URL, opened);
  }
  let result: RemoteHostResult;
  try { result = await ctx.host({ kind: 'tailscale-up' }); } catch { toast(t('remote.tsServe.upFailed'), 5000); return { end: 'failed' }; }
  // If canceled or the view closed during the request, skip browser launch, wait registration and hints.
  if (gen !== generation) return { end: 'cancelled' };
  const up = result.tailscaleUp;
  switch (up?.result) {
    case 'running': return { end: 'settled', state: result.tailscaleServe ?? null };
    case 'login': {
      const opened = await openTsPage(up?.loginUrl ?? null);
      if (gen !== generation) return { end: 'cancelled' };
      return wait_('login', up?.loginUrl ?? null, opened);
    }
    case 'machine-auth': return wait_('machine-auth', TS_ADMIN_MACHINES_URL, false);
    case 'needs-app': return wait_('app', null, false);
    case 'denied': upHint = up?.hint ?? null; ctx.rerender(); return { end: 'hint', hint: up?.hint ?? null };
    case 'missing': return wait_('missing', TS_DOWNLOAD_URL, false);
    default: toast(t('remote.tsServe.upFailed'), 5000); return { end: 'failed' };
  }
}

/**
 * For a .ts.net destination check local Tailscale once. Only when missing, stopped, awaiting login or awaiting device approval,
 * show manual guidance instead of connecting and return false. Call onReady once on readiness to retry connection.
 * Return true to try connecting on read failure or any other state. Never interpret error text.
 * On denied startup pass the hint to onDenied for the connection card if provided, otherwise show a shared notification.
 */
export async function tsConnectGuard(ctx: TsStepContext, address: string, onReady: () => void, onDenied?: (hint: string | null) => void): Promise<boolean> {
  if (!isTsNetAddress(address)) return true;
  const gen = generation;
  let state: TailscaleServeState | null = null;
  try { state = (await ctx.host({ kind: 'tailscale-serve-state' })).tailscaleServe ?? null; } catch { return true; }
  // If the view closed during the read start neither connection nor prompt. Return false to prevent caller continuation.
  if (gen !== generation) return false;
  if (!state || !isTsHumanPhase(state.phase)) return true;
  const recheck = (): void => { cancelTsWait(ctx.owner); void tsConnectGuard(ctx, address, onReady, onDenied).then(go => { if (go) onReady(); }); };
  void runTsHumanStep(ctx, state.phase, { openNow: true, recheck }).then(outcome => {
    if (gen !== generation) return;
    if (outcome.end === 'settled') onReady();
    else if (outcome.end === 'hint' && onDenied) onDenied(outcome.hint);
    else if (outcome.end === 'hint' || outcome.end === 'failed') toast(t('remote.connect.tsCannot'), 6000);
  });
  return false;
}
