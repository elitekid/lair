// Settings and onboarding step one share the engine login panel for app-specific directories.
// Grok and agy support app login. The engine opens the default browser itself at login. The UI never opens the URL directly.
// It requests a browser reopen only. The main process validates and opens the URL read by the backend. Remote agy displays the URL and accepts a pasted code.
import { ENGINE_LABELS, type EngineId, type EngineInfo } from '../shared/contracts.js';
import { confirmDialog, toast } from './modals.js';
import { acceptSnapshot, app, refreshAllAndWait, scheduleRender } from './state.js';
import { createBusyGroup } from './busy.js';
import { messageOf, node } from './util.js';
import { browserLink } from './remote-secrets.js';
import { t } from '../shared/i18n/settings.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as agyText } from '../shared/i18n/acp-engines.js';
import { t as acctText } from '../shared/i18n/engines.js';
import { uiLocale } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';

type LoginAction = 'start' | 'open' | 'cancel' | 'dismiss' | 'logout';
const FAILED = {
  start: 'settings.login.failStart', open: 'settings.login.failOpen', cancel: 'settings.login.failCancel', dismiss: 'settings.login.failDismiss', logout: 'settings.login.failLogout',
} as const satisfies Record<LoginAction, string>;
let busy: LoginAction | 'submit' | null = null;
/** Engines with pending cancellation. Track separately from busy so users can cancel during startup while preventing duplicate cancellations. */
const cancelling = new Set<EngineId>();
/** Show button progress during requests. Waiting for browser approval leaves controls unlocked because no request is pending. Cancellation uses a separate key. */
const loginBusy = createBusyGroup();
const busyKey = (engine: EngineId, action: string): string => `${action === 'cancel' ? 'cancel' : 'login'}:${engine}`;

/** Login action clicked, also used to decide whether to redraw onboarding. */
export function engineLoginBusy(): string { return busy ?? (cancelling.size ? 'cancel' : ''); }

/** Grok settings and account defaults share the same engine-login request. */
export function runEngineLogin(engine: EngineId, action: LoginAction): Promise<void> {
  return act(engine, action);
}

/** Request, apply response state (refresh on failure), clear busy, then redraw. Success, failure and early returns share one exit. */
async function sendLogin(engine: EngineId, action: LoginAction | 'submit', code: string | undefined, failed: (reason: unknown) => string): Promise<void> {
  const cancel = action === 'cancel';
  if (cancel) cancelling.add(engine); else busy = action;
  scheduleRender();
  try {
    await loginBusy.run(busyKey(engine, action), action, async () => {
      try {
        const response = await window.lair.request({ kind: 'engine-login', engine, action, ...(code !== undefined ? { code } : {}) });
        // The open response contains an earlier main process snapshot that could overwrite an intervening cancellation. Fetch current state again.
        if (action === 'open') await refreshAllAndWait(); else acceptSnapshot(response);
      }
      catch (reason) { toast(failed(reason), 5000); await refreshAllAndWait().catch(() => undefined); }
    });
  } finally {
    if (cancel) cancelling.delete(engine); else busy = null;
    scheduleRender();
  }
}

async function act(engine: EngineId, action: LoginAction): Promise<void> {
  if (app.backendUnavailable || (action === 'cancel' ? cancelling.has(engine) : busy)) return;
  const label = ENGINE_LABELS[engine];
  if (action === 'logout' && !await confirmDialog({ title: t('settings.login.logoutTitle', { label }),
    body: engine === 'agy' ? agyText('agy.login.logoutBody') : t('settings.login.logoutBody', { label }), confirmLabel: t('settings.login.logout') })) return;
  await sendLogin(engine, action, undefined, reason => t(FAILED[action], { label, detail: messageOf(reason) }));
}

/** Send the pasted code to agy in remote mode. Read only when sending and never store in state. */
async function submitCode(engine: EngineId, code: string): Promise<void> {
  if (busy || app.backendUnavailable) return;
  await sendLogin(engine, 'submit', code, reason => agyText('agy.login.failSubmit', { detail: messageOf(reason) }));
}

/** Pass engine to show progress on this button during its request. Omit for copy and terminal navigation. */
function actionButton(label: string, primary: boolean, role: string, run: () => void, disabled: boolean, engine?: EngineId): HTMLButtonElement {
  const element = node('button', `btn ${primary ? 'btn-primary' : 'btn-ghost'}`, label);
  element.type = 'button';
  element.dataset.role = role;
  element.disabled = disabled;
  element.addEventListener('click', run);
  if (engine) {
    const action = role.slice('login:'.length);
    loginBusy.paint(busyKey(engine, action), action, element, () => !disabled);
  }
  return element;
}

function clock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' });
}

/**
 * Engine login panel, or null for engines without app login or with nothing to display.
 * terminalLogin provides an agy fallback when URL or terminal connection acquisition fails. needed supplies the login prompt.
 */
export function engineLoginBlock(engine: EngineId, info: EngineInfo | undefined, options: { terminalLogin?: () => void; needed?: string } = {}): HTMLElement | null {
  if (!info?.appLogin) return null;
  const label = ENGINE_LABELS[engine];
  const disabled = Boolean(busy) || app.backendUnavailable;
  // Allow cancellation during other requests. Block only duplicate cancellations.
  const cancelDisabled = app.backendUnavailable || cancelling.has(engine);
  const box = node('div', 'lair-engine-login');
  const actions = node('div', 'lair-settings-actions');
  const login = info.login;
  if (login?.state === 'starting') {
    box.append(node('p', 'lair-setup-text', t('settings.login.gettingUrl')));
    actions.append(actionButton(commonText('common.cancel'), false, 'login:cancel', () => { void act(engine, 'cancel'); }, cancelDisabled, engine));
  } else if ((login?.state === 'waiting' || login?.state === 'submitting') && (login.input === 'code' || !login.code)) {
    // Code-free agy login normally opens the browser and waits. Remote mode (input: code) shows a URL and accepts a pasted code.
    const until = login.expiresAt ? clock(login.expiresAt) : '';
    const submitting = login.state === 'submitting' || busy === 'submit';
    if (login.input !== 'code') {
      box.append(node('p', 'lair-setup-text', agyText('agy.login.browserWait') + (until ? agyText('agy.login.until', { time: until }) : '')));
      actions.append(actionButton(busy === 'open' ? t('settings.login.reopening') : t('settings.login.reopen'), false, 'login:open', () => { void act(engine, 'open'); }, disabled, engine));
      // Allow copying the URL for manual opening if the browser fails to launch. Disable without a URL.
      const localAddress = login.url ?? '';
      actions.append(actionButton(commonText('common.copy'), false, 'login:copy', () => {
        void window.lair.copyText(localAddress).then(() => toast(t('settings.login.copied')), reason => toast(messageOf(reason), 4000));
      }, !localAddress));
    } else {
      const here = browserLink(login.url, 'btn btn-ghost');
      box.append(node('p', 'lair-setup-text', agyText('agy.login.codeHint') + (until ? agyText('agy.login.until', { time: until }) : '')));
      if (login.url) box.append(node('p', 'sp-desc lair-wrap', login.url));
      if (here) actions.append(here);
      else actions.append(actionButton(busy === 'open' ? t('settings.login.reopening') : acctText('engines.acct.btn.reopen'), false, 'login:open', () => { void act(engine, 'open'); }, disabled || submitting, engine));
      const address = login.url ?? '';
      actions.append(actionButton(commonText('common.copy'), false, 'login:copy', () => {
        void window.lair.copyText(address).then(() => toast(t('settings.login.copied')), reason => toast(messageOf(reason), 4000));
      }, !address));
      const wrap = node('div', 'sp-ap-auth-code-wrap');
      if (submitting) wrap.setAttribute('aria-busy', 'true');
      wrap.append(node('span', 'sp-ap-auth-code-hint', acctText('engines.acct.login.pasteCode')));
      if (submitting) wrap.append(node('span', 'sp-ap-auth-code-hint', acctText('engines.acct.login.verifying')));
      const input = node('input', 'sp-ap-auth-code lair-engine-code');
      input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false; input.disabled = submitting;
      input.dataset.engineCode = engine;
      input.dataset.dictation = 'off'; // Login codes are secret. Disable dictation.
      input.setAttribute('aria-label', acctText('engines.acct.login.codeLabel'));
      const send = (): void => {
        const code = input.value.trim();
        if (!code) { toast(acctText('engines.acct.toast.pasteCode')); return; }
        void submitCode(engine, code);
      };
      input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); send(); } });
      wrap.append(input);
      // For unverified codes, show the reason below the field and allow pasting again.
      if (login.error) {
        const error = node('div', 'sp-ap-auth-code-hint lair-setup-error lair-wrap', wireLocal(login.errorI18n, login.error));
        error.setAttribute('role', 'alert');
        wrap.append(error);
      }
      actions.append(actionButton(submitting ? acctText('engines.acct.btn.checking') : acctText('engines.acct.btn.submitCode'), true, 'login:submit', send, disabled || submitting, engine));
      box.append(wrap);
    }
    actions.append(actionButton(cancelling.has(engine) ? t('settings.login.cancelling') : commonText('common.cancel'), false, 'login:cancel', () => { void act(engine, 'cancel'); }, cancelDisabled, engine));
  } else if (login?.state === 'waiting') {
    const until = login.expiresAt ? clock(login.expiresAt) : '';
    // Remote views (web or another computer) add a local browser link and copy button. Use device-specific browser guidance when linked.
    const here = browserLink(login.url, 'btn btn-ghost');
    box.append(node('p', 'lair-setup-text', here
      ? t('settings.login.waitingHere') + (until ? t('settings.login.waitingUntil', { time: until }) : '')
      : t('settings.login.waiting') + (until ? t('settings.login.waitingUntil', { time: until }) : '') + t('settings.login.waitingHint')));
    const code = node('div', 'lair-setup-cmd');
    code.append(node('code', 'lair-login-code', login.code ?? ''));
    box.append(code);
    if (login.url) box.append(node('p', 'sp-desc lair-wrap', t('settings.login.openUrl', { url: login.url })));
    if (here) {
      actions.append(here);
      const address = login.url ?? '';
      const copy = actionButton(commonText('common.copy'), false, 'login:copy', () => {
        void window.lair.copyText(address).then(() => toast(t('settings.login.copied')), reason => toast(messageOf(reason), 4000));
      }, false);
      actions.append(copy);
    }
    if (!here) actions.append(actionButton(busy === 'open' ? t('settings.login.reopening') : t('settings.login.reopen'), false, 'login:open', () => { void act(engine, 'open'); }, disabled, engine));
    actions.append(actionButton(cancelling.has(engine) ? t('settings.login.cancelling') : commonText('common.cancel'), false, 'login:cancel', () => { void act(engine, 'cancel'); }, cancelDisabled, engine));
  } else if (login?.state === 'failed') {
    box.append(node('p', 'lair-setup-error lair-wrap', (login.error ? wireLocal(login.errorI18n, login.error) : '') || t('settings.login.failedDefault')));
    actions.append(
      actionButton(busy === 'start' ? t('settings.login.gettingUrlBusy') : t('settings.login.retry'), true, 'login:start', () => { void act(engine, 'start'); }, disabled, engine),
      actionButton(commonText('common.close'), false, 'login:dismiss', () => { void act(engine, 'dismiss'); }, disabled, engine));
    // Offer terminal login only when obtaining the URL or terminal connection failed, based on failure.
    if (options.terminalLogin && (login.failure === 'no-url' || login.failure === 'no-pty')) {
      const terminal = options.terminalLogin;
      box.append(node('p', 'sp-desc lair-wrap', agyText('agy.login')));
      actions.append(actionButton(agyText('agy.terminalLogin'), false, 'login:terminal', terminal, Boolean(busy) || app.backendUnavailable));
    }
  } else if (info.state === 'login-required' || info.state === 'unknown') {
    // An unknown state does not establish a login requirement. Omit the prompt and offer login again, plus logout if an account exists.
    const unknown = info.state === 'unknown';
    if (!unknown) box.append(node('p', 'lair-setup-text', options.needed ?? t('settings.login.needed', { label })));
    actions.append(actionButton(busy === 'start' ? t('settings.login.gettingUrlBusy') : t(unknown ? 'settings.login.relogin' : 'settings.login.login'), true, 'login:start', () => { void act(engine, 'start'); }, disabled, engine));
    if (unknown && info.account && info.account.kind !== 'none') {
      actions.append(actionButton(busy === 'logout' ? t('settings.login.loggingOut') : t('settings.login.logout'), false, 'login:logout', () => { void act(engine, 'logout'); }, disabled, engine));
    }
  } else if (info.account && info.account.kind !== 'none' && info.state !== 'checking') {
    actions.append(actionButton(busy === 'logout' ? t('settings.login.loggingOut') : t('settings.login.logout'), false, 'login:logout', () => { void act(engine, 'logout'); }, disabled, engine));
  } else {
    return null;
  }
  box.append(actions);
  return box;
}
