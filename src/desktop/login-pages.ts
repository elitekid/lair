import { shell } from 'electron';
import type { Snapshot } from '../shared/contracts';
import { isAgyLoginPage } from '../logic/agy-login-page';

/** Match a URL with a regex or a parser (agy). */
type LoginPage = { test(url: string): boolean };

/**
 * For app-specific directory logins, open the default browser only when the URL read from engine output
 * matches the entire pattern. The renderer can request opening but cannot supply the URL.
 */
export const LOGIN_PAGES = new Map<string, LoginPage>([
  ['grok', /^https:\/\/accounts\.x\.ai\/oauth2\/device\?user_code=[A-Z0-9]{4,10}(?:-[A-Z0-9]{4,10})?$/],
  // For agy require a Google OAuth URL with exactly one antigravity callback redirect_uri, as in src/logic/agy-login-page.ts.
  ['agy', { test: isAgyLoginPage }],
]);
/**
 * Additional account login patterns follow the Claude URL check in native/processes/login.pruv for Claude
 * and the primary account's x.ai device code URL for Grok.
 * Restrict Codex to https://auth.openai.com/.
 */
export const ACCOUNT_LOGIN_PAGES = new Map<string, LoginPage>([
  ['claude', /^https:\/\/(?:claude\.com|claude\.ai)\/[\w/.-]*oauth\/authorize\?[\w%&=.~+-]+$/],
  ['grok', LOGIN_PAGES.get('grok')!],
  ['agy', LOGIN_PAGES.get('agy')!],
  ['codex', /^https:\/\/auth\.openai\.com\/[\w\-./?%&=~+#:]*$/],
]);

/** Open the local login browser only for a full match against the engine's URL pattern. */
export async function openLoginPages(snapshot: Snapshot, request: { kind?: unknown; engine?: unknown; accountId?: unknown }): Promise<void> {
  if (request.kind === 'engine-login') {
    const engine = String(request.engine);
    const pattern = LOGIN_PAGES.get(engine);
    const url = snapshot.engines?.[engine as keyof Snapshot['engines']]?.login?.url;
    if (pattern && typeof url === 'string' && pattern.test(url)) await shell.openExternal(url);
  }
  if (request.kind === 'account-login') {
    const id = String(request.accountId);
    for (const [engine, info] of Object.entries(snapshot.engines ?? {})) {
      const url = info?.accounts?.find(item => item.id === id)?.login?.url;
      const pattern = ACCOUNT_LOGIN_PAGES.get(engine);
      if (pattern && typeof url === 'string' && pattern.test(url)) await shell.openExternal(url);
    }
  }
}
