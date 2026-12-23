/** Start the workspace after registration and session checks. Keep styles in head and transplant #app. */
import { createWebBridge, type WebBridgeSession } from './bridge';
import { onPreparedCount, openPreparedList } from './bridge-prepared';
import { t } from '../shared/i18n/web';
import { loadStylesheet, webFetch, WebUiError } from './util';

let workLoaded = false;
let webBridge: ReturnType<typeof createWebBridge> | null = null;

/** Hide registration and session panels only on success so callers can retry with authentication intact. */
export async function bootWork(session: WebBridgeSession, logout: () => Promise<void>): Promise<void> {
  await loadStylesheet('/lair/web/renderer/styles.css');
  await loadStylesheet('/lair/web/work.css');

  const html = await webFetch('/lair/web/work.html', { credentials: 'same-origin' }).then(response => {
    if (!response.ok) throw new WebUiError(t('web.work.loadFailed'));
    return response.text();
  });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const app = doc.getElementById('app');
  if (!app) throw new WebUiError(t('web.work.structureMissing'));
  // Match the connecting screen's text from the start so the bar and label stay still.
  const wait = app.querySelector<HTMLElement>('#boot-veil .boot-veil-wait');
  if (wait) {
    wait.removeAttribute('data-i18n');
    wait.textContent = t('web.login.connecting');
    wait.hidden = false;
  }

  // Hide the workspace before mounting. finishLanguageBoot reveals it, with a 3s fallback in app.css if scripts fail.
  if (!workLoaded) document.documentElement.setAttribute('data-i18n-pending', '');

  const mount = document.getElementById('lair-work-mount') ?? (() => {
    const el = document.createElement('div');
    el.id = 'lair-work-mount';
    document.body.append(el);
    return el;
  })();

  // Reuse a single WebSocket bridge across retries.
  if (!webBridge) webBridge = createWebBridge(session, logout);
  window.lair = webBridge;
  mount.replaceChildren(app);
  injectWebChrome(mount, logout);

  if (!workLoaded) {
    try {
      await loadScriptOnce('/lair/web/work.js');
      workLoaded = true;
    } catch (error) {
      // Remove the full-screen mount so it cannot intercept clicks on Retry even when empty. Retry recreates it.
      mount.remove();
      document.documentElement.removeAttribute('data-i18n-pending');
      throw error;
    }
  }

  document.body.classList.add('lair-web-work-active');
  // Match the desktop workspace title (work.html). Keep the product name untranslated.
  document.title = 'Lair';
  for (const id of ['register-panel', 'session-panel']) {
    const panel = document.getElementById(id);
    if (panel) panel.hidden = true;
  }
}

function injectWebChrome(mount: HTMLElement, logout: () => Promise<void>): void {
  const header = mount.querySelector('.header-right');
  if (!header || header.querySelector('#lair-web-logout')) return;
  const btn = document.createElement('button');
  btn.id = 'lair-web-logout';
  btn.type = 'button';
  btn.className = 'icon-btn lair-web-logout';
  btn.title = t('web.login.logout');
  btn.textContent = t('web.login.logoutShort');
  btn.addEventListener('click', () => { void logout(); });
  header.prepend(btn);
  // At phone widths the header pushes logout out of view. Show it at the bottom of the sidebar (work.css, up to 600px).
  const side = document.createElement('button');
  side.id = 'lair-web-logout-side';
  side.type = 'button';
  side.className = 'btn btn-ghost';
  side.textContent = t('web.login.logout');
  side.addEventListener('click', () => { void logout(); });
  mount.querySelector('#sidebar')?.append(side);
  // Let users reopen hidden requests whenever any remain, even if all were sent and only need clearing.
  // Count only unresolved requests (waiting or unconfirmed). Omit the count when none remain.
  const pending = document.createElement('button');
  pending.id = 'lair-web-prepared-open';
  pending.type = 'button';
  pending.className = 'icon-btn lair-web-logout';
  pending.hidden = true;
  pending.title = t('web.prepared.reopenTitle');
  pending.addEventListener('click', openPreparedList);
  header.prepend(pending);
  // At 960px and below the right header group scrolls horizontally on overflow (work.css). On load and resize,
  // show New conversation and Settings at the end. Scroll back for less frequent actions like review and logout (checked at 390px).
  const toEnd = () => { header.scrollLeft = header.scrollWidth; };
  onPreparedCount(({ total, unresolved }) => {
    // Adding or widening leading buttons leaves the group size unchanged, so the observer misses it. Keep the end in view if already there.
    const atEnd = header.scrollWidth - header.clientWidth - header.scrollLeft < 2;
    pending.hidden = total === 0;
    pending.textContent = unresolved > 0 ? t('web.prepared.reopen', { count: unresolved }) : t('web.prepared.reopenNone');
    // Only the count shows at 960px and below (work.css ::after). Render zero to avoid an empty pill.
    pending.dataset.count = String(unresolved);
    if (atEnd) toEnd();
  });
  // Show the connection pill and host screen control on the web too. remote-settings.ts hides the return-to-local control here.
  document.documentElement.classList.add('lair-web-remote-bar');
  new ResizeObserver(toEnd).observe(header);
  const startView = mount.querySelector<HTMLElement>('#start-view');
  if (startView) startView.hidden = true;
}

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => { script.remove(); reject(new WebUiError(t('web.work.scriptFailed'))); };
    document.body.append(script);
  });
}
