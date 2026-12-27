/**
 * SSH branch of the client connection form.
 * Links containing s= and manual SSH connections use window.lair.remote.sshConnect instead of connect.
 * The desktop validates links. Only check for s with URLSearchParams here. Branch solely on result kind and code, never on text.
 * Read the host account password from the field, clear it immediately upon submission and never store it.
 * Pass remote-settings.ts components as arguments to avoid circular imports. The caller removes subscriptions and listeners via the returned cleanup function.
 */
import { toast } from './modals.js';
import { node } from './util.js';
import { t } from '../shared/i18n/remote.js';
import { formatSshRoute, isTailscaleAddress, parseSshLink, type SshRoute } from '../remote/ssh-route.js';

/** Detect SSH support by capability, including in the web workspace. */
export const sshSupported = (): boolean => typeof window.lair.remote.ssh === 'function' && typeof window.lair.remote.sshConnect === 'function';

/** Map codes to user messages. Unknown codes get a generic failure message. */
export function sshCodeText(code: string | null | undefined): string {
  const value = code ?? '';
  if (value.startsWith('register:')) return t('remote.ssh.err.register');
  switch (value) {
    case 'auth': return t('remote.ssh.err.auth');
    case 'hostkey': return t('remote.ssh.err.hostkey');
    case 'refused': return t('remote.ssh.err.refused');
    case 'timeout': return t('remote.ssh.err.timeout');
    case 'forward': return t('remote.ssh.err.forward');
    case 'negotiate': return t('remote.ssh.err.negotiate');
    case 'no-port': return t('remote.ssh.err.noPort');
    case 'forbidden-remote-port': return t('remote.ssh.err.forbiddenPort');
    case 'invalid': return t('remote.ssh.err.invalid');
    case 'unavailable': return t('remote.ssh.err.unavailable');
    case 'cancelled': return t('remote.ssh.err.cancelled');
    case 'key-install-failed': return t('remote.ssh.err.keyInstall');
    case 'missing-ssh': return t('remote.ssh.err.missingSsh');
    case 'busy': return t('remote.ssh.err.busy');
    default: return t('remote.ssh.err.other');
  }
}

// ---------------------------------------------------------------------------
// Input state survives connection form renders.
// ---------------------------------------------------------------------------

/** Raw connection link containing s=. Keep it secret and off screen because it contains the connection code. */
let link = '';
let manualOpen = false;
const manual = { host: '', user: '', port: '22', code: '' };
/** Step requested by the host. 'password' prompts for the account password and 'hostkey' confirms the fingerprint. */
let phase: 'idle' | 'password' | 'hostkey' = 'idle';
let password = '';
let fingerprint = '';
/** User-confirmed fingerprint to include in subsequent calls. */
let confirmedFingerprint = '';
let keyCopied = false;
let working = false;
/** Track a 'missing-ssh' failure to show the OpenSSH install button, installation progress and result message. */
let missingSsh = false;
let installing = false;
let installNote = '';
/** Candidate addresses from the link, displayed and listed as attempted on failure. Unlike the raw link, these are public. */
let linkRoutes: SshRoute[] = [];
/** Last connection failure. Branch only on codes. Display the desktop-generated message below the target box. */
let failure: { code: string; message: string } | null = null;

/** Values for the connection form render key. Never include password text. */
export const sshViewKey = (): string => JSON.stringify([Boolean(link), linkRoutes, failure, manualOpen, manual, phase, Boolean(password), fingerprint, keyCopied, working, missingSsh, installing, installNote]);

export const sshLinkTaken = (): boolean => Boolean(link);

/** Show Retry when no address was reachable (refused, timeout, unexplained exited such as DNS failure, or hostkey-scan with no fingerprint from any address). */
const unreachable = (): boolean => failure !== null && (failure.code === 'refused' || failure.code === 'timeout' || failure.code === 'exited' || failure.code === 'hostkey-scan');

/** Connection button label, or null to keep the default. */
export const sshPrimaryLabel = (): string | null => (sshWanted() && unreachable() ? t('remote.ssh.retry') : null);

/** Keep links containing s= for SSH and return true. Always return false where SSH is unavailable. */
export function captureSshLink(value: string): boolean {
  if (!sshSupported()) return false;
  const trimmed = value.trim();
  if (!/^lair:\/\/pair\?/i.test(trimmed)) return false;
  const params = new URLSearchParams(trimmed.slice(trimmed.indexOf('?') + 1));
  if (!params.has('s')) return false;
  link = trimmed;
  linkRoutes = parseSshLink(params).routes;
  phase = 'idle'; password = ''; fingerprint = ''; confirmedFingerprint = ''; keyCopied = false;
  missingSsh = false; installNote = ''; failure = null;
  return true;
}

/** Should this connection use SSH? */
export const sshWanted = (): boolean => Boolean(link) || (manualOpen && sshSupported() && Boolean(manual.host.trim() || manual.user.trim()));

/** Is there pending input that warrants prompting before leaving settings? */
export const sshDirty = (): boolean => Boolean(link || password || manual.host || manual.user || manual.code || phase !== 'idle');

/** When the address changes, discard only the SSH link and its password and fingerprint progress. Preserve manual fields. */
export function dropSshLink(): void {
  if (!link) return;
  link = ''; linkRoutes = []; password = ''; fingerprint = ''; confirmedFingerprint = ''; phase = 'idle'; keyCopied = false;
  missingSsh = false; installNote = ''; failure = null;
}

/** Discard only secrets such as the link code and account password when closing settings. */
export function forgetSshSecrets(): void {
  link = ''; linkRoutes = []; password = ''; manual.code = ''; fingerprint = ''; confirmedFingerprint = ''; phase = 'idle'; keyCopied = false;
  missingSsh = false; installNote = ''; failure = null;
}

/** Discard everything on cancellation or success. */
export function clearSsh(): void {
  forgetSshSecrets();
  manual.host = ''; manual.user = ''; manual.port = '22';
}

// ---------------------------------------------------------------------------
// Submission
// ---------------------------------------------------------------------------

export interface SshConnectContext {
  deviceName(): string;
  /** Toggle the sending indicator. */
  setBusy(value: boolean): void;
  say(text: string, failed: boolean): void;
  /** Follow the existing registration success flow, including refreshing the list. */
  registered(result: { hostId: string; hostName: string; shortId: string }): Promise<void>;
}

export async function runSshConnect(ctx: SshConnectContext): Promise<void> {
  if (working) return;
  const user = manual.user.trim();
  const host = manual.host.trim();
  const port = Number(manual.port);
  if (!link && (!user || !host || !Number.isInteger(port) || port < 1 || port > 65535)) { ctx.say(t('remote.ssh.needManual'), true); return; }
  if (!link && !manual.code.trim()) { ctx.say(t('remote.ssh.needCode'), true); return; }
  // Move the password to a local variable before sending and clear the field immediately.
  const sent = password;
  password = '';
  const params = {
    ...(link ? { link } : { manual: { user, host, port }, code: manual.code.trim() }),
    deviceName: ctx.deviceName(),
    ...(sent ? { password: sent } : {}),
    ...(confirmedFingerprint ? { hostKeyConfirmed: confirmedFingerprint } : {}),
  };
  missingSsh = false; installNote = ''; failure = null;
  working = true; ctx.setBusy(true); ctx.say(t('remote.connect.registering'), false);
  try {
    const result = await window.lair.remote.sshConnect(params);
    // Show password and fingerprint prompts and errors beside their fields. Clear the card footer.
    if (result.kind === 'need-password') {
      phase = 'password';
      // A second password prompt after submitting a password means it was incorrect.
      if (sent) failure = { code: 'auth', message: '' };
      ctx.say('', false);
    } else if (result.kind === 'confirm-hostkey') {
      phase = 'hostkey'; fingerprint = result.fingerprint;
      ctx.say('', false);
    } else if (result.kind === 'registered') {
      clearSsh();
      await ctx.registered({ hostId: result.hostId, hostName: result.hostName, shortId: result.shortId });
    } else {
      failure = { code: result.code, message: result.code === 'auth' && phase === 'password' ? '' : result.message ?? '' };
      ctx.say('', false);
      // Retrying cannot resolve a changed host key. Discard the confirmed fingerprint.
      if (result.code === 'hostkey') { confirmedFingerprint = ''; fingerprint = ''; phase = 'idle'; }
      if (result.code === 'missing-ssh') missingSsh = true;
    }
  } catch {
    failure = { code: 'other', message: '' };
    ctx.say('', false);
  } finally {
    working = false; ctx.setBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Form components
// ---------------------------------------------------------------------------

function labeled(label: string, id: string, type: string, placeholder: string, value: string, secret: boolean, onInput: (value: string) => void): HTMLElement {
  const wrap = node('label', 'lair-remote-field');
  if (secret) wrap.dataset.secret = '';
  const element = node('input', 'lair-input lair-remote-input');
  element.id = id;
  element.type = type;
  element.placeholder = placeholder;
  element.value = value;
  element.autocomplete = 'off';
  element.spellcheck = false;
  element.disabled = working;
  element.addEventListener('input', () => onInput(element.value));
  wrap.append(node('span', 'rs-field-label', label), element);
  return wrap;
}

async function copyMyKey(redraw: () => void): Promise<void> {
  try {
    const result = await window.lair.remote.ssh({ kind: 'my-public-key' }) as { publicKey: string | null };
    if (!result.publicKey) { toast(t('remote.ssh.noPublicKey'), 5000); return; }
    await window.lair.copyText(result.publicKey);
    keyCopied = true;
    toast(t('remote.ssh.keyCopiedToast'), 3000);
    redraw();
  } catch { toast(t('remote.ssh.noPublicKey'), 5000); }
}

/** After OpenSSH installation, retry once via the same entry point on done. Otherwise leave the reason on the form. Branch only on code. */
async function installClient(rerun: () => void, redraw: () => void): Promise<void> {
  if (installing || working) return;
  installing = true; installNote = ''; redraw();
  let code = 'failed';
  try { code = ((await window.lair.remote.ssh({ kind: 'install-client' })) as { code: string }).code; } catch { code = 'failed'; }
  installing = false;
  if (code === 'done') { missingSsh = false; installNote = ''; redraw(); rerun(); return; }
  installNote = code === 'cancelled' ? t('remote.ssh.install.cancelled') : code === 'unavailable' ? t('remote.ssh.install.unavailable') : t('remote.ssh.install.failed');
  redraw();
}

/** Format link addresses with formatSshRoute, label Tailscale ranges and join with middle dots. */
function routeList(): string {
  return linkRoutes.map(route => {
    const text = formatSshRoute(route) ?? `${route.user}@${route.host}`;
    return isTailscaleAddress(route.host) ? `${text} ${t('remote.ssh.target.tailscaleMark')}` : text;
  }).join(' · ');
}

/** Host account for the password label, from the first link address or manual input. */
const targetUser = (): string => (link ? linkRoutes[0]?.user ?? '' : manual.user.trim());

/** After receiving a link, show the account, candidate addresses and option to clear the link for manual entry. */
function targetBox(redraw: () => void, unlinked: () => void): HTMLElement {
  const box = node('div', 'lair-ssh-target');
  box.append(node('div', 'rs-field-label', t('remote.ssh.target.title')));
  if (linkRoutes.length) {
    box.append(
      node('p', 'sp-desc lair-wrap lair-ssh-target-desc', t('remote.ssh.target.desc', { user: linkRoutes[0]!.user })),
      node('div', 'lair-ssh-routes', routeList()),
    );
  } else box.append(node('p', 'sp-desc lair-wrap lair-ssh-target-desc', t('remote.ssh.target.noRoutes')));
  const clear = node('button', 'lair-ssh-link-button', t('remote.ssh.target.clear'));
  clear.type = 'button';
  clear.dataset.role = 'ssh-link-clear';
  clear.disabled = working;
  clear.addEventListener('click', () => { dropSshLink(); unlinked(); redraw(); });
  box.append(clear);
  return box;
}

/** When no address was reachable, include attempted addresses and guidance about different networks in the error. */
function failureBox(): HTMLElement | null {
  if (!failure) return null;
  const box = node('div', 'lair-ssh-fail');
  box.setAttribute('role', 'alert');
  if (unreachable()) {
    box.append(node('p', 'sp-desc lair-wrap lair-remote-form-note is-error', t('remote.ssh.fail.unreachable')));
    box.append(node('p', 'sp-desc lair-wrap', failure.message || sshCodeText(failure.code)));
    if (linkRoutes.length) box.append(node('p', 'sp-desc lair-wrap', t('remote.ssh.fail.tried')), node('div', 'lair-ssh-routes', routeList()));
    box.append(node('p', 'sp-desc lair-wrap', t('remote.ssh.fail.network')));
  } else {
    box.append(node('p', 'sp-desc lair-wrap lair-remote-form-note is-error', failure.message || sshCodeText(failure.code)));
  }
  return box;
}

/**
 * Connection form steps include the link target if present, error, OpenSSH installation, fingerprint confirmation and password field with public key copying.
 * With a link, replace address entry with this section. Place fingerprint and password fields in sequence directly below the target box.
 * rerun resubmits via the same entry point on fingerprint confirmation, redraw refreshes the form and unlinked clears residual card text after link removal.
 */
export function sshStepNodes(rerun: () => void, redraw: () => void, unlinked: () => void): HTMLElement[] {
  if (!sshSupported()) return [];
  const parts: HTMLElement[] = [];
  if (link) parts.push(targetBox(redraw, unlinked));
  const problem = failureBox();
  if (problem) parts.push(problem);
  if (missingSsh) {
    const install = node('button', 'btn btn-ghost', installing ? t('remote.ssh.installing') : t('remote.ssh.install'));
    install.type = 'button';
    install.dataset.role = 'ssh-install-client';
    install.disabled = working || installing;
    install.addEventListener('click', () => { void installClient(rerun, redraw); });
    parts.push(install);
    if (installNote) parts.push(node('p', 'sp-desc lair-wrap lair-remote-form-note is-error', installNote));
  }
  if (phase === 'hostkey') {
    const box = node('div', 'lair-remote-field lair-ssh-step');
    box.append(
      node('span', 'rs-field-label', t('remote.ssh.fingerprint')),
      node('code', 'rs-command-text', fingerprint),
      node('p', 'sp-desc lair-wrap', t('remote.ssh.confirmKey')),
      node('p', 'sp-desc lair-wrap', t('remote.ssh.fingerprintWhere')),
    );
    const ok = node('button', 'btn btn-ghost lair-ssh-inline-btn', t('remote.ssh.fingerprintOk'));
    ok.type = 'button';
    ok.dataset.role = 'ssh-hostkey-ok';
    ok.disabled = working;
    ok.addEventListener('click', () => { confirmedFingerprint = fingerprint; phase = 'idle'; rerun(); });
    box.append(ok);
    parts.push(box);
  }
  if (phase === 'password') {
    const user = targetUser();
    const box = node('div', 'lair-ssh-step');
    box.append(
      labeled(user ? t('remote.ssh.passwordFieldUser', { user }) : t('remote.ssh.passwordField'), 'remote-ssh-password', 'password', '', password, true, value => { password = value; }),
      node('p', 'sp-desc lair-wrap', t('remote.ssh.passwordNote')),
    );
    const copy = node('button', 'btn btn-ghost lair-ssh-inline-btn', t('remote.ssh.copyKey'));
    copy.type = 'button';
    copy.dataset.role = 'ssh-copy-key';
    copy.disabled = working;
    copy.addEventListener('click', () => { void copyMyKey(redraw); });
    const alt = node('div', 'lair-ssh-key-alt');
    alt.append(node('span', 'sp-desc', t('remote.ssh.keyAltLead')), copy);
    box.append(alt);
    if (keyCopied) box.append(node('p', 'sp-desc lair-wrap', t('remote.ssh.keyPasteGuide')));
    parts.push(box);
  }
  return parts;
}

/** Expandable manual SSH connection section. Return null while a link is active. */
export function sshManualNode(candidates: SshRoute[], redraw: () => void, settings = false): HTMLElement | null {
  if (!sshSupported() || link) return null;
  const more = node('details', 'sv-more');
  more.id = 'more-remote-ssh-connect';
  more.open = manualOpen;
  more.addEventListener('toggle', () => { manualOpen = more.open; });
  const body = node('div', 'sv-more-body');
  if (candidates.length) {
    const pick = node('select', 'lair-input');
    pick.id = 'remote-ssh-target';
    pick.setAttribute('aria-label', t(settings ? 'remote.ssh.targetLabel' : 'remote.ssh.manualHost'));
    pick.append(new Option(t('remote.ssh.manualHost'), ''));
    candidates.forEach((route, index) => pick.append(new Option((route.user ? route.user + '@' : '') + route.host + ':' + route.port, String(index))));
    pick.onchange = () => {
      if (!pick.value) return;
      clearSsh();
      manualOpen = true;
      const route = candidates[Number(pick.value)];
      Object.assign(manual, { ...route, port: String(route.port) });
      redraw();
    };
    if (settings) {
      const label = node('label', 'lair-remote-field');
      label.append(node('span', 'rs-field-label', t('remote.ssh.targetLabel')), pick);
      body.append(label);
    } else body.append(pick);
  }
  if (!settings) body.append(node('p', 'sp-desc lair-wrap', t('remote.ssh.manualDesc')));
  body.append(
    labeled(t('remote.ssh.manualHost'), 'remote-ssh-host', 'text', '192.168.0.10', manual.host, false, value => { manual.host = value; }),
    labeled(t('remote.ssh.manualUser'), 'remote-ssh-user', 'text', '', manual.user, false, value => { manual.user = value; }),
    labeled(t('remote.ssh.manualPort'), 'remote-ssh-port', 'text', '22', manual.port, false, value => { manual.port = value; }),
    labeled(t('remote.connect.codeField'), 'remote-ssh-code', 'text', t('remote.connect.codePlaceholder'), manual.code, true, value => { manual.code = value; }),
  );
  more.append(node('summary', '', t('remote.ssh.manualTitle')), body);
  return more;
}

// ---------------------------------------------------------------------------
// SSH tunnel status in connection details
// ---------------------------------------------------------------------------

type SshState = { state: 'starting' | 'ready' | 'retrying' | 'failed' | 'closed'; code: string | null };
let lastState: SshState | null = null;

/** Line to append to connection details, or null until status arrives. */
export function sshStateLine(): string | null {
  if (!lastState) return null;
  switch (lastState.state) {
    case 'ready': return t('remote.ssh.state.ready');
    case 'starting': return t('remote.ssh.state.starting');
    case 'retrying': return t('remote.ssh.state.retrying');
    case 'closed': return t('remote.ssh.state.closed');
    case 'failed': return t('remote.ssh.state.failed', { reason: sshCodeText(lastState.code) });
  }
  return null;
}

export const sshStateKey = (): string => JSON.stringify(lastState);

/** Subscribe to tunnel status and return an unsubscribe function. Do nothing if unsupported here. */
export function watchSshState(changed: () => void): () => void {
  if (typeof window.lair.remote.onSshState !== 'function') return () => undefined;
  return window.lair.remote.onSshState(next => { lastState = next; changed(); });
}
