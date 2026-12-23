// Site access card above the tab. Match guidance and actions to the access verdict and Google authentication flow in Lair's embedded browser.
// Opening in the default browser does not unblock this tab. Accept actions as arguments without panel state to avoid import cycles.
import type { PreviewTab } from '../shared/contracts.js';
import { registerContextMenu, type MenuItem } from './context-menu.js';
import { node } from './util.js';
import { t } from '../shared/i18n/browser.js';

export type SiteBlockKind = 'blocked' | 'challenge' | 'login';
export type GoogleSiteBlockKind = 'googleLogin' | 'googleSignup' | 'googleOAuth';

const googleOrigin = 'https://accounts.google.com';
const googleOAuthPath = /^\/(?:o\/oauth2|signin\/oauth)(?:\/|$)/;
let lastGoogleAddress: string | undefined;
let lastGoogleKind: GoogleSiteBlockKind | null = null;

export function googleSiteBlockKind(address: string | undefined): GoogleSiteBlockKind | null {
  if (address !== lastGoogleAddress) {
    lastGoogleAddress = address;
    lastGoogleKind = classifyGoogleAddress(address);
  }
  return lastGoogleKind;
}

function classifyGoogleAddress(address: string | undefined): GoogleSiteBlockKind | null {
  if (!address || !/^https:\/\/accounts\.google\.com(?:[:/?#]|$)/i.test(address)) return null;
  let url: URL;
  try { url = new URL(address); } catch { return null; }
  if (url.origin !== googleOrigin) return null;

  const { pathname, searchParams } = url;
  if (googleOAuthPath.test(pathname)) return 'googleOAuth';
  const signup = /^\/(?:signup|lifecycle\/steps\/signup)(?:\/|$)/.test(pathname);
  const login = /^\/(?:v3\/signin|signin|ServiceLogin)(?:\/|$)/.test(pathname);
  if (!signup && !login) return null;
  if (searchParams.getAll('flowName').some(flow => /oauth/i.test(flow))
      || (searchParams.get('client_id') && searchParams.get('redirect_uri'))) return 'googleOAuth';
  const continuation = searchParams.get('continue');
  if (continuation) {
    try {
      const next = new URL(continuation, googleOrigin);
      if (next.origin === googleOrigin && googleOAuthPath.test(next.pathname)) return 'googleOAuth';
    } catch { /* Google's fallback may leave an invalid continuation. */ }
  }
  return signup ? 'googleSignup' : 'googleLogin';
}

/** Return only verdicts requiring a card. Omit rate_limited, unknown and missing verdicts. */
/** Shared by Lair and Chrome tabs (ChromeBridgeTab also has pageAccess). */
export function siteBlockKind(tab: Pick<PreviewTab, 'pageAccess'> | undefined): SiteBlockKind | null {
  const access = tab?.pageAccess;
  return access === 'blocked' || access === 'challenge' || access === 'login' ? access : null;
}

export interface SiteBlockActions {
  button: (label: string, className?: string) => HTMLButtonElement;
  body?: string;
  /** Manual control (takeover). Omit if unavailable or already taken over. */
  takeover?: () => void;
  /** Open in the default browser */
  external?: { label: string; run: () => void };
}

/** One card with a single-line title, brief explanation and two buttons */
export function siteBlockRow(kind: SiteBlockKind | GoogleSiteBlockKind, actions: SiteBlockActions): HTMLElement {
  const row = node('div', 'browser-line browser-site-block');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', t('browser.siteBlock.aria'));
  row.dataset.siteBlock = kind;
  row.append(node('p', 'browser-site-block-title', t(`browser.siteBlock.${kind}.title`)), node('p', 'browser-site-block-body', actions.body ?? t(`browser.siteBlock.${kind}.body`)));
  const list = node('div', 'browser-line-actions');
  if (actions.takeover) {
    const take = actions.button(t('browser.panel.blockedTakeover'), 'btn btn-primary');
    take.addEventListener('click', actions.takeover);
    list.append(take);
  }
  if (actions.external) {
    const outside = actions.button(actions.external.label, 'btn');
    outside.addEventListener('click', actions.external.run);
    list.append(outside);
  }
  if (list.childElementCount) row.append(list);
  return row;
}

/** The card context menu triggers the same two buttons. */
function siteBlockMenu(row: Element): MenuItem[][] | null {
  const items: MenuItem[] = [];
  for (const action of Array.from(row.querySelectorAll<HTMLButtonElement>('button'))) {
    const label = action.textContent?.trim() ?? '';
    if (label) items.push({ label, run: () => action.click() });
  }
  return items.length ? [items] : null;
}

registerContextMenu({ selector: '.browser-line.browser-site-block', build: row => siteBlockMenu(row) });
