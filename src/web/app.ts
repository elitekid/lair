import { bootWork } from './boot-work';
import { t } from '../shared/i18n/web';
import { isWireText } from '../shared/i18n/wire';
import { applyWebStaticText, bootWebLanguage, finishWebLanguageBoot } from './language';
import { collectUnsavedTexts, markReleasedNotice, showLoggedOutNotice, showReleasedNoticeOnce } from './unsaved-exit';
import { currentGate, fetchFreshCsrf, gateMessage, offlineBannerText, plainWebError, sessionRevoked, webFetch, WebUiError } from './util';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

type Registration = { tailscale: boolean; password: boolean; code: boolean; };
let bootstrap: { csrf: string; hostName: string; shortHostId: string; registration: Registration } | null = null;

function showError(text: string): void {
  const el = $('error');
  el.hidden = !text;
  el.textContent = text;
}

function showSessionError(text: string): void {
  const el = $('session-error');
  el.hidden = !text;
  el.textContent = text;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await webFetch(path, { credentials: 'same-origin', ...init, headers: { 'content-type': 'application/json', 'x-lair-web': 'lair.web.v1', ...(init?.headers ?? {}) } });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && currentGate() === 'login') throw new WebUiError(gateMessage('login'));
  if (!response.ok) throw Object.assign(typeof body?.error?.message === 'string' ? new Error(body.error.message) : new WebUiError(t('web.error.request')), { code: typeof body?.error?.code === 'string' ? body.error.code as string : '', ...(isWireText(body?.error?.i18n) ? { i18n: body.error.i18n } : {}) });
  return body as T;
}

const PREP_REFUSALS = new Set(['csrf-invalid', 'prep-invalid', 'prep-required']);

/** Refresh bootstrap and retry once if its cookie expired or another tab replaced it. Rejection precedes registration writes, code attempt counting and auth logging. Never retry network failures or uncertain outcomes. */
async function withPrep<T>(send: (csrf: string) => Promise<T>): Promise<T> {
  try {
    return await send(bootstrap!.csrf);
  } catch (error) {
    if (!PREP_REFUSALS.has((error as { code?: string }).code ?? '')) throw error;
    await loadBootstrap();
    return await send(bootstrap!.csrf);
  }
}

function mode(): 'remembered' | 'public' {
  const picked = document.querySelector<HTMLInputElement>('input[name="mode"]:checked');
  return picked?.value === 'public' ? 'public' : 'remembered';
}

function uaOs(): { name: string; version: string } {
  const nav = navigator;
  // The first 80 userAgent characters miss the browser name. Send only name and major version for host display.
  // Chromium user agents include both Chrome and Safari, so match more specific names first.
  let token: RegExpExecArray | null = null;
  // Match HeadlessChrome/ explicitly because the word boundary before Chrome fails and would leave Safari as the match.
  for (const name of ['Edg(?:e|A|iOS)?', 'OPR', 'OPiOS', 'Firefox', 'FxiOS', 'CriOS', 'HeadlessChrome', 'Chrome', 'Safari']) {
    token = new RegExp(`\\b(${name})/(\\d+)`).exec(nav.userAgent);
    if (token) break;
  }
  return { name: nav.platform || 'browser', version: token ? `${token[1]}/${token[2]}` : nav.userAgent.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') };
}

// Default the registration name to browser and OS so users can distinguish browsers on one host.
function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  const browsers: [RegExp, string][] = [
    [/SamsungBrowser/, t('web.login.browserSamsung')],
    [/Edg(?:e|A|iOS)?\//, 'Edge'],
    [/OPR\/|OPiOS\//, 'Opera'],
    [/Firefox|FxiOS/, 'Firefox'],
    [/CriOS|Chrome/, 'Chrome'],
    [/Safari/, 'Safari'],
  ];
  const browser = browsers.find(([re]) => re.test(ua))?.[1];
  let os: string | undefined;
  if (/iPhone/.test(ua)) os = 'iPhone';
  else if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) os = 'iPad';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Macintosh|Mac OS X/.test(ua)) os = 'Mac';
  else if (/Linux/.test(ua)) os = 'Linux';
  return ([browser, os].filter(Boolean).join(' · ') || t('web.browser')).slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
}


async function loadBootstrap(): Promise<void> {
  const data = await api<NonNullable<typeof bootstrap>>('/lair/web/bootstrap');
  // api parses login HTML with status 200 as {}. Treat it as failure because caching it would prevent Connect from fetching again.
  if (!data?.registration || !data.csrf) throw new WebUiError(t('web.error.request'));
  bootstrap = data;
  $('host-line').textContent = `${data.hostName} · PC ${data.shortHostId}`;
  const noMethod = !data.registration.tailscale && !data.registration.password && !data.registration.code;
  $('route-help').hidden = !noMethod;
  $('route-help').textContent = noMethod ? t('web.login.methodsPending') : '';
  $('branch-code').hidden = !data.registration.code;
  $('branch-password').hidden = !data.registration.password;
  $('tailscale-note').hidden = !data.registration.tailscale;
  const deviceName = $<HTMLInputElement>('device-name');
  if (!deviceName.value) deviceName.value = defaultDeviceName();
}

type SessionBody = {
  device?: { name: string; permission: string; webCredential?: { mode: string; expiresAt: string } };
  changeCsrf?: string;
  tunnel?: string;
  canvasOrigin?: string | null;
  canvasProbe?: string;
  host?: { id: string; name: string; build?: string; os?: string };
  ws?: { app: string; terminal: string; screen: string; protocol: string };
  error?: { message?: string; i18n?: unknown };
};

let clearApproval: () => void = () => {};

async function logout(): Promise<void> {
  showSessionError('');
  let loggedOut = false;
  let setActive: (active: boolean) => void = () => {};
  let declined = false;
  // Set only after save cleanup and the initial unsaved text prompt allow exit. Going back there leaves this false.
  let approved = false;
  let released: () => boolean = () => false;
  let finish: () => Promise<void> = async () => {};
  try {
    const { runPrepareClose, clearLeaveApproval, confirmLeaveUnchanged, finishLeave, setLogoutActive, isHostReleased } = await import('./bridge');
    clearApproval = clearLeaveApproval;
    setActive = setLogoutActive;
    released = isHostReleased;
    finish = finishLeave;
    setActive(true);
    await runPrepareClose();
    approved = true;
    if (isHostReleased()) {
      // The host already revoked access. Skip the logout request that would return 401 and show one registration notice after reload.
      loggedOut = true;
      await finishLeave();
      markReleasedNotice();
      location.reload();
      return;
    }
    const csrf = await fetchFreshCsrf();
    try { await confirmLeaveUnchanged(); } catch (error) { declined = true; throw error; }
    await api('/lair/web/logout', { method: 'POST', headers: { 'x-lair-web-csrf': csrf }, body: '{}' });
    loggedOut = true;
    await finishLeave();
    location.reload();
  } catch (error) {
    // Finish an approved exit if the host revoked access while waiting (bridge flag or unauthorized response).
    // Exclude exits stopped before approval and users who chose to go back at either prompt.
    if (!loggedOut && approved && !declined && (released() || await sessionRevoked())) {
      loggedOut = true;
      try {
        await finish();
        markReleasedNotice();
        location.reload();
        return;
      } catch { /* The user went back at the exit prompt. Handle cancellation below. */ loggedOut = false; }
    }
    // On logout failure keep text and safeguards intact and cancel any approved exit.
    clearApproval();
    if (!loggedOut) setActive(false);
    // Going back after successful logout cannot undo it. Keep the text available to copy.
    if (loggedOut) { showLoggedOutNotice(collectUnsavedTexts()); return; }
    showSessionError(plainWebError(error));
  }
}

type SessionState = 'ok' | 'none' | 'failed';

/** On startup failure keep authentication and show the error, retry and logout in the session panel. */
function showBootFailure(text: string): void {
  $('register-panel').hidden = true;
  $('session-panel').hidden = false;
  $('host-line').textContent = '';
  showSessionError(t('web.login.bootFailure', { reason: text }));
  if (!document.getElementById('retry-btn')) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.id = 'retry-btn';
    retry.className = 'web-primary';
    retry.textContent = t('web.login.retry');
    retry.addEventListener('click', () => { retry.disabled = true; void bootSession().finally(() => { retry.disabled = false; }); });
    $('logout-btn').before(retry);
  }
}

async function trySession(): Promise<SessionState> {
  let response: Response;
  try { response = await webFetch('/lair/web/session', { credentials: 'same-origin', headers: { 'x-lair-web': 'lair.web.v1' } }); }
  catch (error) { showBootFailure(plainWebError(error)); return 'failed'; }
  if (response.status === 401 && currentGate() === 'login') { $('register-panel').hidden = false; showError(gateMessage('login')); return 'failed'; }
  if (response.status === 401 || response.status === 403) return 'none';
  const session = await response.json().catch(() => null) as SessionBody | null;
  if (!response.ok || !session?.device || !session.changeCsrf || !session.ws) {
    // Handled 401 and 403 above. Other errors such as 500, 502 and 503 mean the registration check failed.
    const fallback = response.ok ? t('web.session.checkFailed') : t('web.session.checkFailedStatus', { status: response.status });
    showBootFailure(plainWebError(typeof session?.error?.message === 'string' ? Object.assign(new Error(session.error.message), isWireText(session?.error?.i18n) ? { i18n: session.error.i18n } : {}) : null, fallback));
    return 'failed';
  }
  try {
    showSessionError('');
    await bootWork({ changeCsrf: session.changeCsrf, device: session.device, ws: session.ws, host: session.host, tunnel: session.tunnel, canvasOrigin: session.canvasOrigin ?? null, canvasProbe: session.canvasProbe ?? null }, logout);
    return 'ok';
  } catch (error) {
    showBootFailure(plainWebError(error, t('web.login.workStartFailed')));
    return 'failed';
  }
}

/** Shared by startup and retry. For missing registration (401 or 403), clear the failure notice and show the form. */
async function bootSession(): Promise<void> {
  if ((await trySession()) !== 'none') return;
  $('session-panel').hidden = true;
  showSessionError('');
  try { await loadBootstrap(); }
  catch (error) { $('host-line').textContent = ''; showError(plainWebError(error)); }
  finally { $('register-panel').hidden = false; }
}

async function register(): Promise<void> {
  showError('');
  const registerBtn = $<HTMLButtonElement>('register-btn');
  registerBtn.disabled = true;
  if (!bootstrap) {
    // Initial bootstrap failed. Fetch again to populate the fields, then let the user enter values and press Connect again.
    try { await loadBootstrap(); }
    catch (error) { showError(plainWebError(error)); }
    finally { registerBtn.disabled = false; }
    return;
  }
  try {
    const body: Record<string, unknown> = {
      requestId: crypto.randomUUID(),
      deviceName: $<HTMLInputElement>('device-name').value.trim(),
      mode: mode(),
      kind: 'desktop',
      os: uaOs(),
      app: { version: 'web', build: 'web' },
      accepts: { min: 1, max: 1 },
    };
    const code = ($('code') as HTMLInputElement).value.trim();
    const password = ($('password') as HTMLInputElement).value;
    if (code) body.code = code;
    else if (password) body.password = password;
    await withPrep(csrf => api('/lair/web/register', { method: 'POST', headers: { 'x-lair-web-csrf': csrf }, body: JSON.stringify(body) }));
    await trySession();
  } catch (error) {
    showError(plainWebError(error));
  } finally {
    registerBtn.disabled = false;
  }
}

/** Registration has no WebSocket. Poll the session while open so webFetch can update the offline banner. Back off after repeated failures. */
function startHostProbe(): void {
  let failures = 0;
  const tick = async (): Promise<void> => {
    if (document.body.classList.contains('lair-web-work-active')) return;
    if (!document.hidden) {
      try { await webFetch('/lair/web/session', { credentials: 'same-origin', headers: { 'x-lair-web': 'lair.web.v1' } }); failures = 0; }
      catch { failures += 1; }
    }
    setTimeout(() => void tick(), Math.min(30_000, 4_000 * 2 ** Math.min(failures, 3)));
  };
  setTimeout(() => void tick(), 4_000);
}

void (async () => {
  bootWebLanguage();
  applyWebStaticText();
  finishWebLanguageBoot();
  if (!document.getElementById('lair-web-offline-banner')) {
    const banner = document.createElement('div');
    banner.id = 'lair-web-offline-banner';
    banner.className = 'lair-web-offline-banner';
    banner.textContent = currentGate() === 'login' || currentGate() === 'redirect' ? gateMessage(currentGate() as 'login' | 'redirect') : offlineBannerText();
    document.body.prepend(banner);
  }
  startHostProbe();
  showReleasedNoticeOnce();
  $('register-btn').addEventListener('click', () => void register());
  $('logout-btn')?.addEventListener('click', () => void logout());
  // Keep the form hidden as in index.html until the server checks saved registration. Show only connection progress during recovery.
  // Reveal the form only for missing, expired or revoked registration (401 or 403).
  await bootSession();
})();
