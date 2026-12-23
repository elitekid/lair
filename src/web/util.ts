/** Shared web bridge utilities for base64url and stylesheet loading. */
import { t } from '../shared/i18n/web';
import { wireLocal, wireOf } from '../shared/i18n/wire';

/** Locally translated UI error. plainWebError displays it verbatim to distinguish it from raw English browser errors. */
export class WebUiError extends Error {}

export function base64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fileTargetQuery(target: unknown): string {
  return `/lair/web/file?t=${encodeURIComponent(base64urlEncode(JSON.stringify(target)))}`;
}

export function loadStylesheet(href: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) { resolve(); return; }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = () => resolve();
    link.onerror = () => reject(new WebUiError(t('web.style.loadFailed', { href })));
    document.head.append(link);
  });
}

export function triggerBrowserDownload(url: string, name: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.rel = 'noopener';
  anchor.click();
}

/** Fetch a single-use CSRF token immediately before each mutation. Keep it in memory only and never reuse it. */
export async function fetchFreshCsrf(): Promise<string> {
  const response = await webFetch('/lair/web/session', { credentials: 'same-origin', headers: { 'x-lair-web': 'lair.web.v1' } });
  if (!response.ok) throw new WebUiError(t('web.session.recheckFailed'));
  const body = await response.json().catch(() => null) as { changeCsrf?: string } | null;
  if (!body?.changeCsrf) throw new WebUiError(t('web.session.csrfFailed'));
  return body.changeCsrf;
}

export function hostUnreachableText(): string { return t('web.hostUnreachable'); }

/** Detect external auth interception such as Access. login means a non-Lair 401, redirect means rerouting and reached means Lair responded. */
export type WebGate = 'login' | 'redirect' | 'reached';
export function gateMessage(gate: 'login' | 'redirect'): string { return gate === 'login' ? t('web.gate.login') : t('web.gate.redirect'); }
export function offlineBannerText(): string { return t('web.offlineBanner'); }

/** Default same-origin headers. X-Requested-With makes Cloudflare Access return 401 instead of redirecting expired sessions to login. */
const XHR_HEADERS = { 'X-Requested-With': 'XMLHttpRequest' };

let gateNow: WebGate | null = null;
const gateListeners = new Set<(gate: WebGate | null) => void>();
export function currentGate(): WebGate | null { return gateNow; }
export function onGateChange(listener: (gate: WebGate | null) => void): () => void { gateListeners.add(listener); return () => gateListeners.delete(listener); }

/** Cache the result and update the offline banner with external login guidance for login or redirect. */
function setGate(gate: WebGate | null): void {
  gateNow = gate;
  const banner = document.getElementById('lair-web-offline-banner');
  if (banner) banner.textContent = gate === 'login' || gate === 'redirect' ? gateMessage(gate) : offlineBannerText();
  for (const listener of gateListeners) listener(gate);
}

/** Diagnose network failure once per outage. Reset when Lair responds or connectivity returns. */
let outageProbed = false;
export function resetOutage(): void {
  outageProbed = false;
  if (gateNow !== 'reached') setGate('reached');
}

/**
 * After a network failure, probe /lair/web/session once with redirect:'manual' to detect external login.
 * Avoid /lair/web/bootstrap because it regenerates registration values and invalidates those held by the UI.
 */
export async function judgeNetworkFailure(): Promise<WebGate | null> {
  if (outageProbed) return gateNow;
  outageProbed = true;
  try {
    const response = await fetch('/lair/web/session', { redirect: 'manual', credentials: 'same-origin', headers: { ...XHR_HEADERS, 'x-lair-web': 'lair.web.v1' } });
    if (response.type === 'opaqueredirect') { setGate('redirect'); return 'redirect'; }
    if (response.status === 401 && !(await isLairError(response))) { setGate('login'); return 'login'; }
    // A proxy unable to reach its upstream tells us nothing about Lair. Leave the result undecided.
    if (!(await reachedHost(response))) return gateNow;
    // Lair only returns JSON. A non-JSON 200 such as login HTML does not establish reachability.
    if (!response.redirected && /^application\/json/i.test(response.headers.get('content-type') ?? '')) { setGate('reached'); return 'reached'; }
    setGate('redirect');
    return 'redirect';
  } catch { return gateNow; }
}

/** Localize raw browser and network errors. Preserve WebUiError and Korean host messages, and report network failures as an unreachable host. */
export function plainWebError(error: unknown, fallback = t('web.error.request')): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  // Translate a host-supplied message key into the current UI language. Fall through for unknown keys.
  const own = wireOf(error);
  if (own) { const text = wireLocal(own, '\u0000'); if (text !== '\u0000') return text; }
  if (error instanceof TypeError || /failed to fetch|networkerror|load failed|network request failed|network connection/i.test(message)) return hostUnreachableText();
  return error instanceof WebUiError || (error as { ui?: unknown } | null)?.ui === true || /[가-힣]/.test(message) ? message : fallback;
}

/** In workspaces with a WebSocket, only bridge.ts controls the offline banner. Report HTTP failures on individual requests. */
let socketManagesBanner = false;
export function setSocketManagesBanner(on: boolean): void { socketManagesBanner = on; }

/** Toggle the offline banner. */
export function markHostOffline(offline: boolean): void {
  document.documentElement.classList.toggle('lair-web-offline', offline);
}

/**
 * Wrap fetch to localize network errors. Only pages without a WebSocket (registration) use HTTP outcomes to toggle the offline banner.
 */
export async function webFetch(input: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(XHR_HEADERS)) headers.set(name, value);
  try { response = await fetch(input, { ...init, headers }); }
  catch {
    if (!socketManagesBanner) markHostOffline(true);
    const gate = await judgeNetworkFailure();
    throw new WebUiError(gate === 'login' || gate === 'redirect' ? gateMessage(gate) : hostUnreachableText());
  }
  // A 401 outside the Lair error format indicates an external login challenge.
  const external = response.status === 401 && !(await isLairError(response));
  // The Lair API never redirects. Redirects come from external login or an address change.
  const redirected = !external && response.redirected;
  const reached = !external && !redirected && await reachedHost(response);
  if (external) setGate('login');
  else if (redirected) setGate('redirect');
  else if (reached) resetOutage();
  if (!socketManagesBanner) markHostOffline(!reached);
  return response;
}

/** Check for the Lair error shape { ok: false, error: { code, message } }. */
async function isLairError(response: Response): Promise<boolean> {
  if (!/^application\/json/i.test(response.headers.get('content-type') ?? '')) return false;
  const body = await response.clone().json().catch(() => null) as { ok?: unknown; error?: { code?: unknown; message?: unknown } | null } | null;
  return Boolean(body && typeof body === 'object' && body.ok === false && body.error && typeof body.error === 'object'
    && typeof body.error.code === 'string' && typeof body.error.message === 'string');
}

/** Identify host responses. Exclude proxy or tunnel failures (502, 504, 520–530) and accept 503 only with the host's JSON error shape. */
async function reachedHost(response: Response): Promise<boolean> {
  const status = response.status;
  if (status === 502 || status === 504 || (status >= 520 && status <= 530)) return false;
  if (status !== 503) return true;
  // Require the host error format from reply in src/remote/runtime.ts.
  return isLairError(response);
}

/** Check for a host-issued session 401 (revoked, expired or unregistered). Proxy and network failures do not imply revocation. */
export async function sessionRevoked(): Promise<boolean> {
  const response = await fetch('/lair/web/session', { credentials: 'same-origin', headers: { ...XHR_HEADERS, 'x-lair-web': 'lair.web.v1' } }).catch(() => null);
  if (!response || response.status !== 401) return false;
  const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
  return typeof body?.error?.code === 'string' && ['device-revoked', 'device-expired', 'not-registered', 'no-cookie'].includes(body.error.code);
}
