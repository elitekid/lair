import type { WebContents } from 'electron';
import { SITE_DATA_KINDS, type SiteDataKind } from '../../shared/browser-site-data';
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserAction, BrowserCall } from '../../shared/preview-agent';
import { READ_OUTPUT_BYTES } from './read-limits';

type SiteDataAction = Extract<BrowserAction, { op: 'cookies' | 'clear-site-data' }>;

/** Localize browser_cookies and browser_clear_site_data results to the call language. Reject non-HTTP(S) tabs with an engine-readable message. */
export async function siteDataForAgent(action: SiteDataAction, webContents: WebContents, ctx: { check(): void; acted: boolean; language: BrowserCall['language'] }): Promise<string> {
  ctx.check();
  if (!/^https?:$/.test(new URL(webContents.getURL() || 'about:blank').protocol)) throw new Error(engineText(RT.siteDataHttpOnly, ctx.language));
  if (action.op === 'cookies') return `${engineText(RT.cookies, ctx.language)}\n${JSON.stringify(await listCookies(webContents, READ_OUTPUT_BYTES - 512))}`;
  ctx.acted = true;
  return `${engineText(RT.siteDataCleared, ctx.language)}\n${JSON.stringify(await clearSiteData(webContents, action.kinds))}`;
}

/** Handle only cookies sent to the current URL and never return values. */
export async function listCookies(webContents: WebContents, maxBytes?: number) {
  const url = new URL(webContents.getURL());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('site-data-http-only');
  const cookies = await webContents.session.cookies.get({ url: url.href });
  const result = {
    origin: url.origin,
    cookies: cookies.slice(0, 200).map(cookie => ({
      name: cookie.name, domain: cookie.domain, path: cookie.path,
      expires: cookie.expirationDate === undefined ? 'session' : new Date(cookie.expirationDate * 1000).toISOString(),
      httpOnly: cookie.httpOnly, secure: cookie.secure, sameSite: cookie.sameSite,
    })),
    truncated: cookies.length > 200,
  };
  // Trim whole entries so the AI result limit preserves valid JSON.
  if (maxBytes !== undefined) {
    while (result.cookies.length && Buffer.byteLength(JSON.stringify(result)) > maxBytes) {
      result.cookies.pop();
      result.truncated = true;
    }
  }
  return result;
}

export async function clearSiteData(webContents: WebContents, kinds: readonly SiteDataKind[] = SITE_DATA_KINDS) {
  const url = new URL(webContents.getURL());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('site-data-http-only');
  if (!Array.isArray(kinds) || !kinds.every(kind => SITE_DATA_KINDS.includes(kind))) throw new Error('site-data-invalid-kinds');
  const cleared = [...new Set(kinds)];
  const session = webContents.session;
  let cookiesRemoved = 0;
  if (cleared.includes('cookies')) {
    const cookies = await session.cookies.get({ url: url.href });
    for (const cookie of cookies) {
      const host = (cookie.domain ?? '').replace(/^\./, '');
      if (!host) continue;
      await session.cookies.remove(`${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`, cookie.name);
      cookiesRemoved++;
    }
  }
  if (cleared.includes('storage')) {
    // Keep websql for legacy cleanup even though recent Electron types omit it.
    const storages = ['localstorage', 'indexdb', 'filesystem', 'websql'] as Electron.ClearStorageDataOptions['storages'];
    await session.clearStorageData({ origin: url.origin, storages });
    await webContents.executeJavaScript(`if (location.origin === ${JSON.stringify(url.origin)}) sessionStorage.clear()`).catch(() => {});
  }
  if (cleared.includes('cache')) {
    await session.clearStorageData({ origin: url.origin, storages: ['cachestorage', 'serviceworkers'] });
  }
  return { origin: url.origin, cookiesRemoved, kinds: cleared };
}
