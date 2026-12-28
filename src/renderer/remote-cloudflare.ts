/**
 * Cloudflare route in the settings wizard for access from other devices
 * and the Cloudflare section under Details.
 * Support named tunnels on a new custom domain and tokens for existing tunnels. Recompute steps from RemoteCloudflareStatus and remote state each time.
 * One Start runs through completion, pausing only for manual login. Decide solely from ok, code and status values, never message text.
 * Keep tunnel tokens only in the DOM input, never module variables, keys or logs. Clear only after successful saving so failures require no repasting. This view never receives login URLs.
 * Use one Cloudflare status subscription and one wait timer. Release both when stopWizard calls stopCloudflare.
 * Avoid circular imports of remote-wizard.ts. Receive wizard blocking and connection link creation via CloudflareRunContext.
 */
import type { RemoteCloudflareAction, RemoteCloudflareCode, RemoteCloudflareResult, RemoteCloudflareStatus, RemoteHostAction, RemoteHostResult, RemoteStatus } from '../remote/shared.js';
import { confirmDialog, toast } from './modals.js';
import { node } from './util.js';
import { humanStepBox } from './remote-human-step.js';
import type { SshKeysDeps } from './remote-ssh-keys.js';
import { t } from '../shared/i18n/remote.js';
import { isPublicHostname, isSubdomainLabel } from '../remote/cloudflare-route.js';

export interface CloudflareDeps extends SshKeysDeps {
  status(): RemoteStatus | null;
  cvSection(id: string, title: string, ...content: Node[]): HTMLElement;
  run(action: RemoteHostAction): Promise<RemoteHostResult | null>;
  /** Save cloudflare route, enabled state and https://<hostname> via the shared route change confirmation. True on success. */
  saveCloudflareRoute(address: string): Promise<boolean>;
}

/** The wizard supplies block recording (always false) and connection link creation. */
export interface CloudflareRunContext {
  block(step: string, reason: string): false;
  ensureLink(): Promise<boolean>;
}

export interface CloudflareStepDef { id: string; label: string; done: boolean }

type Branch = 'named' | 'token';
type WaitResult = 'ok' | 'timeout' | 'cancelled';

const DASHBOARD_URL = 'https://dash.cloudflare.com/';
const RUN_WAIT_MS = 90_000;
const CHECK_WAIT_MS = 30_000;
// Allow four desktop retries of unreachable at 15-second intervals plus margin.
const UNREACHABLE_WAIT_MS = 75_000;
/** Safety timeout slightly beyond the desktop's 15-minute login limit ensures no wait remains pending. */
const LOGIN_WAIT_MS = 16 * 60_000;

let cf: RemoteCloudflareStatus | null = null;
let branch: Branch = 'named';
let branchChosen = false;
let readRequested = false;
let unsubscribe: (() => void) | null = null;
let deps: CloudflareDeps | null = null;
let lastKey = '';
/** Details action such as stopping or deleting in progress. */
let working = false;
/** Show the manual step while the login child process runs. */
let loginWaiting = false;
let blockedCode: RemoteCloudflareCode | null = null;
/** After permission or login blocks, log in again on retry even if already authenticated. */
let forceLogin = false;
/** Show domain input if domain detection failed (zone-unknown). */
let domainNeeded = false;
/** Show the name input in the blocked step for rejected subdomains (name-invalid, name-taken or dns-conflict). */
let renameNeeded = false;
let aborted = false;
let waiter: { test(status: RemoteCloudflareStatus): boolean; finish(result: WaitResult): void } | null = null;
/** Preserve in-progress fields across renders. Never store tokens here. */
const draft = { name: '', domain: '', host: '' };
/**
 * Reuse the token input node across renders to preserve typing. Only the input holds its value.
 * Only tokenValue reads it. Clear only after successful saving. Clear and release on page exit.
 */
let tokenField: HTMLInputElement | null = null;

const cur = (): RemoteCloudflareStatus | null => cf;
const stopped = (): boolean => aborted;

export const cloudflareSupported = (): boolean => window.lair.remote.mode !== 'remote'
  && typeof window.lair.remote.cloudflare === 'function' && typeof window.lair.remote.onCloudflareState === 'function';

/** Render key values include only allowlisted nonsecret status fields. */
export const cloudflareKey = (): string | null => cloudflareSupported()
  ? JSON.stringify([branch, loginWaiting, waiter !== null, working, blockedCode, domainNeeded, renameNeeded, cf])
  : null;

/** Sync keys and request an unforced render of changed sections only. Skip rendering after leaving the page and unsubscribing. */
function redraw(): void {
  if (!unsubscribe) return;
  lastKey = cloudflareKey() ?? '';
  deps?.rerender();
}

/** New status from events or actions wakes waiters and triggers rendering only on key changes. */
function apply(next: RemoteCloudflareStatus): void {
  cf = next;
  if (!branchChosen) { branchChosen = true; if (next.mode) branch = next.mode; }
  if (next.zone) domainNeeded = false;
  if (waiter?.test(next)) waiter.finish('ok');
  if ((cloudflareKey() ?? '') !== lastKey) redraw();
}

async function call(action: RemoteCloudflareAction): Promise<RemoteCloudflareResult | null> {
  try {
    const result = await window.lair.remote.cloudflare(action);
    apply(result.status);
    return result;
  } catch { return null; }
}

/** Read initial status once and subscribe only while the remote settings page is visible. stopCloudflare unsubscribes. */
export function ensureCloudflareRead(next: CloudflareDeps): void {
  deps = next;
  if (!cloudflareSupported()) return;
  if (!unsubscribe) unsubscribe = window.lair.remote.onCloudflareState(apply);
  if (readRequested) return;
  readRequested = true;
  void Promise.resolve().then(async () => { await call({ kind: 'status' }); });
}

/** Release waits and unsubscribe on wizard exit. Desktop cleans up the login child after at most 15 minutes. */
export function stopCloudflare(): void {
  aborted = true;
  loginWaiting = false;
  waiter?.finish('cancelled');
  unsubscribe?.();
  unsubscribe = null;
  readRequested = false;
  // Never retain a partially entered secret token.
  if (tokenField) tokenField.value = '';
  tokenField = null;
}

/** Read without clearing the input. Use the value only locally and never store it. */
const tokenValue = (): string => tokenField?.value.trim() ?? '';

/** One wait resolves immediately on an existing match. Always clear its timeout on completion. */
function waitFor(test: (status: RemoteCloudflareStatus) => boolean, ms: number): Promise<WaitResult> {
  waiter?.finish('cancelled');
  return new Promise<WaitResult>(resolve => {
    const now = cur();
    if (now && test(now)) { resolve('ok'); return; }
    const timer = setTimeout(() => finish('timeout'), ms);
    const entry = { test, finish };
    function finish(result: WaitResult): void {
      clearTimeout(timer);
      if (waiter === entry) waiter = null;
      resolve(result);
    }
    waiter = entry;
    // Rerender immediately to show Cancel now that a wait is active.
    redraw();
  });
}

/** Used by wizard Cancel and the login panel's stop button. */
export function cancelCloudflareWait(): void { waiter?.finish('cancelled'); }
/** Show Cancel for pending waits except login, which has its own stop button. */
export const cloudflareCanCancel = (): boolean => waiter !== null && !loginWaiting;

// ---------------------------------------------------------------------------
// Messages for every RemoteCloudflareCode
// ---------------------------------------------------------------------------

const CODE_KEY = {
  'missing-binary': 'remote.cf.code.missing-binary',
  'unsupported-platform': 'remote.cf.code.unsupported-platform',
  'download-failed': 'remote.cf.code.download-failed',
  'digest-mismatch': 'remote.cf.code.digest-mismatch',
  'binary-broken': 'remote.cf.code.binary-broken',
  'login-running': 'remote.cf.code.login-running',
  'login-timeout': 'remote.cf.code.login-timeout',
  'login-cancelled': 'remote.cf.code.login-cancelled',
  'login-failed': 'remote.cf.code.login-failed',
  'login-needed': 'remote.cf.code.login-needed',
  'cert-invalid': 'remote.cf.code.cert-invalid',
  'no-zone': 'remote.cf.code.no-zone',
  'zone-unknown': 'remote.cf.code.zone-unknown',
  'name-invalid': 'remote.cf.code.name-invalid',
  'name-taken': 'remote.cf.code.name-taken',
  'dns-conflict': 'remote.cf.code.dns-conflict',
  'permission': 'remote.cf.code.permission',
  'network': 'remote.cf.code.network',
  'api-failed': 'remote.cf.code.api-failed',
  'create-failed': 'remote.cf.code.create-failed',
  'route-failed': 'remote.cf.code.route-failed',
  'token-invalid': 'remote.cf.code.token-invalid',
  'token-storage-unavailable': 'remote.cf.code.token-storage-unavailable',
  'token-locked': 'remote.cf.code.token-locked',
  'state-unreadable': 'remote.cf.code.state-unreadable',
  'edge-down': 'remote.cf.code.edge-down',
  'door-off': 'remote.cf.code.door-off',
  'public-unreachable': 'remote.cf.code.public-unreachable',
  'public-protected': 'remote.cf.code.public-protected',
  'delete-busy': 'remote.cf.code.delete-busy',
  'delete-failed': 'remote.cf.code.delete-failed',
  'dns-cleanup-failed': 'remote.cf.code.dns-cleanup-failed',
  'target-changed': 'remote.cf.code.target-changed',
  'busy': 'remote.cf.code.busy',
  'guest-mode': 'remote.cf.code.guest-mode',
  'failed': 'remote.cf.code.failed',
} as const satisfies Record<RemoteCloudflareCode, string>;

/** Map codes to user messages with a generic failure for unknown future codes. */
export function cloudflareCodeText(code: RemoteCloudflareCode | null | undefined): string {
  return t(code && Object.prototype.hasOwnProperty.call(CODE_KEY, code) ? CODE_KEY[code] : CODE_KEY.failed);
}

/** Codes requiring another login */
const LOGIN_CODES: ReadonlySet<RemoteCloudflareCode> = new Set<RemoteCloudflareCode>(['login-timeout', 'login-cancelled', 'login-failed', 'login-needed', 'cert-invalid', 'no-zone', 'permission']);
/** Codes requiring a name change */
const RENAME_CODES: ReadonlySet<RemoteCloudflareCode> = new Set<RemoteCloudflareCode>(['name-invalid', 'name-taken', 'dns-conflict']);

/** Wizard retry label when blocked. Null for generic retry. */
export function cloudflareRetryLabel(): string | null {
  if (!blockedCode) return null;
  if (LOGIN_CODES.has(blockedCode)) return t('remote.cf.retry.login');
  if (RENAME_CODES.has(blockedCode)) return t('remote.cf.retry.rename');
  if (blockedCode === 'public-protected') return t('remote.cf.retry.check');
  return null;
}

/** Record a block by code. Retry login on the next attempt for login issues. Always return false. */
function blockCode(ctx: CloudflareRunContext, step: string, code: RemoteCloudflareCode): false {
  blockedCode = code;
  if (LOGIN_CODES.has(code)) forceLogin = true;
  if (code === 'zone-unknown') domainNeeded = true;
  if (RENAME_CODES.has(code)) renameNeeded = true;
  return ctx.block(step, cloudflareCodeText(code));
}

const failCall = (ctx: CloudflareRunContext, step: string): false => ctx.block(step, t('remote.cf.block.callFailed'));

/** Clear blocks including domainNeeded on branch or route changes or fresh starts. */
export function cloudflareReset(): void { blockedCode = null; forceLogin = false; domainNeeded = false; renameNeeded = false; draft.domain = ''; }

/** Cloudflare URL just verified by the wizard (https://<hostname>) or null if unknown. */
export const cloudflareAddress = (): string | null => (cf?.hostname ? `https://${cf.hostname}` : null);

// ---------------------------------------------------------------------------
// Compute steps from current values
// ---------------------------------------------------------------------------

const routeSaved = (value: RemoteStatus, host: string): boolean => value.settings.cloudflare.enabled
  && (value.settings.cloudflare.via ?? 'cloudflare') === 'cloudflare' && value.settings.addresses.includes(`https://${host}`);

/** Return the saved tunnel's branch only if different from selection. Otherwise return null including when none is saved. */
const savedOtherMode = (): Branch | null => {
  const mode = cf?.mode ?? null;
  return mode && mode !== branch ? mode : null;
};
/** Step to block and guidance when another branch is saved. Choose a step that cannot complete under this condition. */
const otherModeStep = (): string => branch === 'token' ? 'cf-token' : 'cf-create';
const otherModeText = (): string => t(branch === 'token' ? 'remote.cf.block.savedNamed' : 'remote.cf.block.savedToken');

/** Branch steps precede the wizard's link step. All remain incomplete before status loads. Ignore completion from a different saved branch. */
export function cloudflareStepDefs(value: RemoteStatus): CloudflareStepDef[] {
  const s = cf;
  const host = s?.hostname ?? null;
  const mine = savedOtherMode() === null;
  const bin: CloudflareStepDef = { id: 'cf-bin', label: t('remote.cf.step.bin'), done: Boolean(s?.binary.found) };
  const run: CloudflareStepDef = { id: 'cf-run', label: t('remote.cf.step.run'), done: mine && s?.run.state === 'ready' };
  const door: CloudflareStepDef = { id: 'cf-door', label: t('remote.cf.step.door'), done: mine && Boolean(host) && value.state !== 'off' && routeSaved(value, host ?? '') };
  // Access-protected URLs cannot be reached by Lair on another computer and never count as complete.
  const check: CloudflareStepDef = { id: 'cf-check', label: t('remote.cf.step.check'), done: mine && checkedOk(s) };
  // Follow execution order by enabling remote access before starting the tunnel.
  if (branch === 'token') return [bin, { id: 'cf-token', label: t('remote.cf.step.token'), done: mine && s?.mode === 'token' && Boolean(s.tokenSaved) }, door, run, check];
  const routed = mine && s?.mode === 'named' && s.stage === 'routed';
  return [bin,
    { id: 'cf-login', label: t('remote.cf.step.login'), done: !loginWaiting && (Boolean(s?.loggedIn) || routed) },
    { id: 'cf-create', label: t('remote.cf.step.create'), done: routed },
    door, run, check];
}

/** Text for the active step and manual action panel for login. */
export function cloudflareNow(stepId: string): { note: string; extra?: HTMLElement } {
  switch (stepId) {
    case 'cf-bin': return { note: t('remote.cf.note.installing') };
    case 'cf-login': return loginWaiting ? { note: '', extra: loginBox() } : { note: '' };
    case 'cf-create': return { note: t('remote.cf.note.creating') };
    case 'cf-token': return { note: t('remote.cf.note.saving') };
    case 'cf-run': return { note: t('remote.cf.note.waitingRun') };
    case 'cf-check': return { note: t('remote.cf.note.checking') };
    default: return { note: '' };
  }
}

/** Manual login outside the app in a browser. */
function loginBox(): HTMLElement {
  return humanStepBox({
    now: t('remote.cf.login.now'),
    steps: [t('remote.cf.login.s1'), t('remote.cf.login.s2'), t('remote.cf.login.s3')],
    why: t('remote.cf.login.why'),
    auto: t('remote.cf.login.auto'),
  }, [
    { label: t('remote.cf.login.reopen'), role: 'cf-login-reopen', onClick: () => { void reopenLogin(); } },
    { label: t('remote.human.quit'), role: 'cf-login-quit', onClick: () => { void quitLogin(); } },
  ], 'remote-cf-login-box');
}

async function reopenLogin(): Promise<void> {
  const result = await call({ kind: 'login-reopen' });
  if (!result?.ok) toast(t('remote.cf.login.reopenFailed'), 5000);
}

async function quitLogin(): Promise<void> {
  const pending = call({ kind: 'login-cancel' });
  cancelCloudflareWait();
  await pending;
}

// ---------------------------------------------------------------------------
// One Start runs to completion, pausing only for login.
// ---------------------------------------------------------------------------

async function ensureBinary(ctx: CloudflareRunContext): Promise<boolean> {
  const step = 'cf-bin';
  if (cur()?.binary.found) return true;
  const result = await call({ kind: 'install' });
  if (stopped()) return false;
  if (!result) return failCall(ctx, step);
  if (!result.ok) return blockCode(ctx, step, result.code ?? 'missing-binary');
  return result.status.binary.found ? true : blockCode(ctx, step, 'binary-broken');
}

async function ensureLogin(ctx: CloudflareRunContext): Promise<boolean> {
  const step = 'cf-login';
  const forced = forceLogin;
  const first = cur();
  if (!forced && (first?.loggedIn || (first?.mode === 'named' && first.stage === 'routed'))) return true;
  if (!first?.loginRunning) {
    forceLogin = false;
    // Send fresh for forced login after permission or authentication issues even with an existing certificate.
    const result = await call(forced ? { kind: 'login', fresh: true } : { kind: 'login' });
    if (stopped()) return false;
    if (!result) return failCall(ctx, step);
    if (!result.ok && result.code !== 'login-running') return blockCode(ctx, step, result.code ?? 'login-failed');
  }
  loginWaiting = true; redraw();
  const waited = await waitFor(status => (forced ? !status.loginRunning : status.loggedIn || !status.loginRunning), LOGIN_WAIT_MS);
  loginWaiting = false; redraw();
  if (stopped()) return false;
  if (waited === 'cancelled') return blockCode(ctx, step, 'login-cancelled');
  if (waited === 'timeout') return blockCode(ctx, step, 'login-timeout');
  // Prioritize this login's failure reason since an old certificate can keep loggedIn true after failed reauthentication.
  const code = cur()?.loginCode ?? null;
  if (code) return blockCode(ctx, step, code);
  return cur()?.loggedIn ? true : blockCode(ctx, step, 'login-failed');
}

async function ensureCreate(ctx: CloudflareRunContext): Promise<boolean> {
  const step = 'cf-create';
  if (cur()?.mode === 'named' && cur()?.stage === 'routed') return true;
  const subdomain = (draft.name.trim() || cur()?.suggestedName || '').toLowerCase();
  if (!isSubdomainLabel(subdomain)) return blockCode(ctx, step, 'name-invalid');
  // Send user input only if domain detection fails. Try without it first and show the field on zone-unknown.
  const typed = draft.domain.trim().toLowerCase();
  let domain: string | undefined;
  // Send only while visible (domainNeeded). Skip stale values hidden by route or branch changes.
  if (domainNeeded && !cur()?.zone && typed) {
    if (!isPublicHostname(typed)) { blockedCode = 'zone-unknown'; domainNeeded = true; return ctx.block(step, t('remote.cf.block.domainInvalid')); }
    domain = typed;
  }
  const result = await call({ kind: 'create', subdomain, ...(domain ? { domain } : {}) });
  if (stopped()) return false;
  if (!result) return failCall(ctx, step);
  if (!result.ok) return blockCode(ctx, step, result.code ?? 'create-failed');
  renameNeeded = false;
  return cur()?.mode === 'named' && cur()?.stage === 'routed' ? true : blockCode(ctx, step, 'route-failed');
}

function normalizeHost(value: string): string {
  const host = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
  return isPublicHostname(host) ? host : '';
}

/** Check both token and public URL fields unless a saved token already exists. */
const tokenInputsReady = (): boolean => (cur()?.mode === 'token' && Boolean(cur()?.tokenSaved)) || (Boolean(tokenValue()) && Boolean(normalizeHost(draft.host)));

/** Keep the token local and never store it. Clear the input only after successful saving. runCloudflare checks for input first. */
async function ensureToken(ctx: CloudflareRunContext): Promise<boolean> {
  const step = 'cf-token';
  if (cur()?.mode === 'token' && cur()?.tokenSaved) return true;
  const result = await call({ kind: 'save-token', token: tokenValue(), hostname: normalizeHost(draft.host) });
  if (stopped()) return false;
  if (!result) return failCall(ctx, step);
  if (!result.ok) return blockCode(ctx, step, result.code ?? 'token-invalid');
  if (tokenField) tokenField.value = '';
  if (!(cur()?.mode === 'token' && cur()?.tokenSaved)) return blockCode(ctx, step, 'failed');
  draft.host = '';
  return true;
}

/** 4. Enable remote access and save the route via existing enable and save-settings before tunnel startup. */
async function ensureDoor(d: CloudflareDeps, ctx: CloudflareRunContext): Promise<boolean> {
  const step = 'cf-door';
  const host = cur()?.hostname ?? null;
  if (!host) return ctx.block(step, t('remote.cf.block.noHost'));
  let value = d.status();
  if (!value) return false;
  if (value.state === 'off' && !(await d.run({ kind: 'enable' }))) return ctx.block(step, t('remote.cf.block.door'));
  if (stopped()) return false;
  value = d.status();
  if (value && !routeSaved(value, host) && !(await d.saveCloudflareRoute(`https://${host}`))) return ctx.block(step, t('remote.cf.block.door'));
  return !stopped();
}

/** 5. Start and verify the tunnel after enabling remote access. On door-off, reenable access and retry startup once. */
async function ensureRun(d: CloudflareDeps, ctx: CloudflareRunContext): Promise<boolean> {
  const step = 'cf-run';
  if (cur()?.run.state === 'ready') return true;
  let result = await call({ kind: 'start' });
  if (stopped()) return false;
  if (result && !result.ok && result.code === 'door-off') {
    if (!(await ensureDoor(d, ctx))) return false;
    result = await call({ kind: 'start' });
    if (stopped()) return false;
  }
  if (!result) return failCall(ctx, step);
  if (!result.ok) return blockCode(ctx, step, result.code ?? 'failed');
  const waited = await waitFor(status => status.run.state === 'ready' || status.run.state === 'failed', RUN_WAIT_MS);
  if (stopped()) return false;
  if (waited === 'cancelled') return ctx.block(step, t('remote.cf.block.cancelled'));
  if (waited === 'timeout') return ctx.block(step, t('remote.cf.block.runTimeout'));
  return cur()?.run.state === 'ready' ? true : blockCode(ctx, step, cur()?.run.code ?? 'edge-down');
}

const checkedOk = (status: RemoteCloudflareStatus | null): boolean => status?.publicCheck === 'ok';
/** Verification finished with ok or protected. End protected as blocked. */
const checkSettled = (status: RemoteCloudflareStatus): boolean => status.publicCheck === 'ok' || status.publicCheck === 'protected';

/** 6. Only ok passes public URL verification. Block protected (Access login) and unreachable since Lair on another computer cannot pass Access. */
async function ensureCheck(ctx: CloudflareRunContext): Promise<boolean> {
  const step = 'cf-check';
  if (checkedOk(cur())) return true;
  const result = await call({ kind: 'check' });
  if (stopped()) return false;
  if (!result) return failCall(ctx, step);
  if (!result.ok) return blockCode(ctx, step, result.code ?? 'public-unreachable');
  const pendingCheck = (status: RemoteCloudflareStatus): boolean => status.publicCheck === 'checking' || status.publicCheck === 'unknown';
  const now = cur();
  if (now && pendingCheck(now)) {
    const waited = await waitFor(status => !pendingCheck(status), CHECK_WAIT_MS);
    if (stopped()) return false;
    if (waited === 'cancelled') return ctx.block(step, t('remote.cf.block.cancelled'));
  }
  if (!cur() || !checkSettled(cur()!)) {
    // Wait before blocking on unreachable during DNS propagation because desktop retries in the background.
    const waited = await waitFor(checkSettled, UNREACHABLE_WAIT_MS);
    if (stopped()) return false;
    if (waited === 'cancelled') return ctx.block(step, t('remote.cf.block.cancelled'));
  }
  if (checkedOk(cur())) return true;
  return blockCode(ctx, step, cur()?.publicCheck === 'protected' ? 'public-protected' : 'public-unreachable');
}

/**
 * On Start skip completed steps using current values. Record any block on that step and stop.
 * For tokens check token and public URL before downloading tools. On missing input block the token step without other actions.
 */
export async function runCloudflare(d: CloudflareDeps, ctx: CloudflareRunContext): Promise<void> {
  deps = d;
  aborted = false;
  blockedCode = null;
  if (savedOtherMode()) { ctx.block(otherModeStep(), otherModeText()); return; }
  if (branch === 'token' && !tokenInputsReady()) { ctx.block('cf-token', t('remote.cf.block.needToken')); return; }
  if (!(await ensureBinary(ctx))) return;
  if (branch === 'named') {
    if (!(await ensureLogin(ctx))) return;
    if (!(await ensureCreate(ctx))) return;
  } else if (!(await ensureToken(ctx))) return;
  if (!(await ensureDoor(d, ctx))) return;
  if (!(await ensureRun(d, ctx))) return;
  if (!(await ensureCheck(ctx))) return;
  await ctx.ensureLink();
}

// ---------------------------------------------------------------------------
// Wizard branch selection, address and token fields
// ---------------------------------------------------------------------------

function textField(id: string, aria: string, value: string, disabled: boolean, onInput: (next: string) => void, options: { placeholder?: string; secret?: boolean } = {}): HTMLInputElement {
  const element = node('input', 'lair-input lair-remote-input');
  element.id = id;
  element.type = options.secret ? 'password' : 'text';
  if (options.secret) element.dataset.secret = '';
  element.value = value;
  element.placeholder = options.placeholder ?? '';
  element.setAttribute('aria-label', aria);
  element.spellcheck = false;
  element.autocomplete = 'off';
  element.disabled = disabled;
  element.addEventListener('input', () => onInput(element.value));
  return element;
}

function branchPick(running: boolean, reset: () => void, blockStep: (step: string, reason: string) => void): HTMLElement {
  const group = node('div', 'rs-cf-branch');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', t('remote.cf.branch.aria'));
  for (const id of ['named', 'token'] as const) {
    const label = node('label', 'lair-remote-tunnel-option');
    const input = node('input');
    input.type = 'radio';
    input.name = 'remote-cf-branch';
    input.id = `remote-cf-branch-${id}`;
    input.checked = id === branch;
    input.disabled = running;
    input.addEventListener('change', () => {
      if (!input.checked || running || id === branch) return;
      branch = id; branchChosen = true; blockedCode = null; forceLogin = false; domainNeeded = false; renameNeeded = false;
      reset();
      // If a different branch has a saved tunnel, stop and explain how to remove it.
      if (savedOtherMode()) blockStep(otherModeStep(), otherModeText());
      redraw();
    });
    label.append(input, node('span', '', id === 'named' ? t('remote.cf.branch.named') : t('remote.cf.branch.token')));
    group.append(label);
  }
  return group;
}

/** Show the subdomain field and a domain field only if detection failed. Render each field ID in just one place. */
function createFields(running: boolean): HTMLElement {
  const s = cur();
  const field = node('div', 'rs-cf-field');
  const nameLocked = running || (s?.mode === 'named' && s.stage === 'routed');
  // For existing tunnels show the actual address prefix. A suggested name in a locked field could imply a different URL.
  const madeLabel = s?.mode === 'named' && s.stage === 'routed' && s.hostname && s.zone && s.hostname.endsWith(`.${s.zone}`) ? s.hostname.slice(0, -(s.zone.length + 1)) : '';
  field.append(textField('remote-cf-name', t('remote.cf.addr.nameAria'), madeLabel || draft.name || s?.suggestedName || '', nameLocked, next => { draft.name = next; }));
  if (s?.zone) field.append(node('span', 'rs-cf-suffix', `. ${s.zone}`));
  else if (domainNeeded) {
    field.append(node('span', 'rs-cf-suffix', '.'));
    field.append(textField('remote-cf-domain', t('remote.cf.addr.domainAria'), draft.domain, running, next => { draft.domain = next; }, { placeholder: t('remote.cf.addr.domainPlaceholder') }));
  } else field.append(node('span', 'rs-cf-suffix', `. ${t('remote.cf.addr.domainPending')}`));
  return field;
}

/** Move name and domain fields into the blocked row for correction. Return them to the public URL row after creation. */
const createFieldsInRow = (): boolean => branch === 'named' && (domainNeeded || renameNeeded) && !(cf?.mode === 'named' && cf.stage === 'routed');

/**
 * Fields and buttons for blocked or active wizard steps only. Null if absent.
 * cf-create shows name and domain fields with the block reason. cf-token offers guidance and a new tunnel option when secure storage is unavailable.
 * reset clears wizard blocks.
 */
export function cloudflareStepExtra(stepId: string, running: boolean, reset: () => void): HTMLElement | null {
  if (stepId === 'cf-create' && createFieldsInRow()) return createFields(running);
  if (stepId === 'cf-token' && branch === 'token' && blockedCode === 'token-storage-unavailable' && deps) {
    const actions = node('div', 'rs-actions rs-wiz-actions');
    actions.append(deps.button(t('remote.cf.tokenStorage.useNamed'), () => {
      branch = 'named'; branchChosen = true; blockedCode = null; forceLogin = false; domainNeeded = false; renameNeeded = false;
      reset();
      redraw();
    }, { disabled: running || deps.locked(), role: 'cf-use-named' }));
    return actions;
  }
  return null;
}

/** Place branch selection and branch-specific fields below the wizard selector. reset clears blocks and blockStep records one on a step. */
export function cloudflareOptionRows(d: CloudflareDeps, running: boolean, reset: () => void, blockStep: (step: string, reason: string) => void): HTMLElement[] {
  const s = cur();
  const pick = d.cvRow('row-remote-cf-branch', t('remote.cf.branch.aria'), [], branchPick(running, reset, blockStep));
  const rows: HTMLElement[] = [pick];
  if (branch === 'named') {
    const row = d.cvRow('row-remote-cf-address', t('remote.cf.addr.title'), [d.descText(t('remote.cf.addr.desc'))]);
    // Fields needing correction in the blocked tunnel creation and address linking step appear inside that row via cloudflareStepExtra.
    if (!createFieldsInRow()) {
      const fields = createFields(running);
      fields.classList.add('cv-side');
      row.append(fields);
    }
    rows.push(row);
  } else if (s?.mode === 'token' && s.tokenSaved) {
    rows.push(d.cvRow('row-remote-cf-token', t('remote.cf.token.title'), [d.descText(t('remote.cf.token.saved', { host: s.hostname ?? '-' }))]));
  } else {
    const row = d.cvRow('row-remote-cf-token', t('remote.cf.token.title'), [d.descText(t('remote.cf.token.desc'))]);
    const field = node('div', 'rs-cf-field cv-below');
    // Never put token input in variables or keys. Reuse its node to preserve typing across renders and read and clear it on Start.
    if (!tokenField) tokenField = textField('remote-cf-token', t('remote.cf.token.tokenAria'), '', running, () => { /* Secret value must never be retained. */ }, { secret: true });
    tokenField.disabled = running;
    field.append(tokenField);
    field.append(textField('remote-cf-host', t('remote.cf.token.hostAria'), draft.host, running, next => { draft.host = next; }, { placeholder: t('remote.cf.token.hostPlaceholder') }));
    row.append(field);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Cloudflare section under Details
// ---------------------------------------------------------------------------

function runText(status: RemoteCloudflareStatus): string {
  switch (status.run.state) {
    case 'ready': return t('remote.cf.more.run.ready', { n: status.run.connections });
    case 'starting': return t('remote.cf.more.run.starting');
    case 'retrying': return t('remote.cf.more.run.retrying');
    case 'failed': return t('remote.cf.more.run.failed');
    default: return t('remote.cf.more.run.stopped');
  }
}

/** Run one status row action and report failure using its code message. */
async function act(action: RemoteCloudflareAction, done?: string): Promise<void> {
  if (working) return;
  working = true; redraw();
  try {
    const result = await call(action);
    if (!result) toast(t('remote.cf.block.callFailed'), 5000);
    else if (!result.ok) toast(cloudflareCodeText(result.code), 6000);
    else if (done) toast(done, 3000);
  } finally { working = false; redraw(); }
}

async function confirmThen(title: string, body: string, confirmLabel: string, action: RemoteCloudflareAction, done: string): Promise<void> {
  if (working) return;
  if (await confirmDialog({ title, body, confirmLabel, danger: true })) await act(action, done);
}

/** Cloudflare section under Details. Return null for unreadable status or no Cloudflare record on this computer. */
export function cloudflareSection(d: CloudflareDeps): HTMLElement | null {
  const s = cf;
  if (!cloudflareSupported() || !s || !(s.mode || s.tunnel || s.tokenSaved || s.pending)) return null;
  deps = d;
  const lines: string[] = [];
  if (s.mode) lines.push(s.mode === 'token' ? t('remote.cf.more.modeToken') : t('remote.cf.more.modeNamed'));
  lines.push(runText(s));
  if ((s.run.state === 'failed' || s.run.state === 'retrying') && s.run.code) lines.push(cloudflareCodeText(s.run.code));
  if (s.hostname) lines.push(t('remote.cf.more.address', { address: `https://${s.hostname}` }));
  if (s.pending) lines.push(t('remote.cf.more.pending', { reason: cloudflareCodeText(s.pending) }));
  const rows: Node[] = [d.cvRow('row-remote-cf-status', t('remote.cf.more.title'), [d.descText(lines.join('\n'))])];
  const off = working || d.locked();
  const buttons: HTMLElement[] = [];
  if (s.mode) {
    buttons.push(s.run.state === 'stopped'
      ? d.button(t('remote.cf.more.restart'), () => { void act({ kind: 'start' }); }, { disabled: off, role: 'cf-restart' })
      : d.button(t('remote.cf.more.stop'), () => { void act({ kind: 'stop' }); }, { disabled: off, role: 'cf-stop' }));
  }
  const tunnel = s.tunnel;
  if (s.mode === 'named' && tunnel) {
    buttons.push(d.button(t('remote.cf.more.delete'), () => {
      void confirmThen(t('remote.cf.more.deleteTitle'), t('remote.cf.more.deleteBody'), t('remote.cf.more.confirmDelete'), { kind: 'delete', tunnelId: tunnel.id }, t('remote.cf.more.deleted'));
    }, { danger: true, disabled: off, role: 'cf-delete' }));
  }
  if (s.mode === 'token' && s.tokenSaved) {
    buttons.push(d.button(t('remote.cf.more.deleteToken'), () => {
      void confirmThen(t('remote.cf.more.deleteTokenTitle'), t('remote.cf.more.deleteTokenBody'), t('remote.cf.more.confirmDelete'), { kind: 'delete', tunnelId: tunnel?.id ?? '' }, t('remote.cf.more.deleted'));
    }, { danger: true, disabled: off, role: 'cf-delete-token' }));
  }
  if (s.pending) {
    buttons.push(d.button(t('remote.cf.more.forget'), () => {
      void confirmThen(t('remote.cf.more.forgetTitle'), t('remote.cf.more.forgetBody'), t('remote.cf.more.confirmForget'), { kind: 'forget' }, t('remote.cf.more.forgot'));
    }, { disabled: off, role: 'cf-forget' }));
    const link = node('a', 'btn btn-ghost', t('remote.cf.more.dash'));
    link.href = DASHBOARD_URL; link.target = '_blank'; link.rel = 'noopener noreferrer';
    buttons.push(link);
  }
  if (buttons.length) {
    const actions = node('div', 'rs-actions rs-wiz-actions cv-side');
    actions.append(...buttons);
    const holder = node('div', 'sp-row');
    holder.id = 'row-remote-cf-actions';
    holder.append(actions);
    rows.push(holder);
  }
  return d.cvSection('cv-h-remote-cloudflare', t('remote.cf.more.section'), d.cvCard(...rows));
}
