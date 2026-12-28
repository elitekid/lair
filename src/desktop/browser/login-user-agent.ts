// Google refuses new sign-ins here while the User-Agent looks like plain Chrome, so only its sign-in hosts see Lair named in it.
// Every other page and request keeps the Chrome-style value, because search and some sites block other product names.
// Both values must follow the address: the request header (session-runtime.ts) and navigator.userAgent (per page, from new-view.ts).
import type { OnBeforeSendHeadersListenerDetails, Session, WebContents, WebFrameMain } from 'electron';

export interface LoginUserAgent {
  /** The Chrome-style value used everywhere else. */
  plain: string;
  /** The value that names Lair, for sign-in hosts. */
  named: string;
  /** Client hint values as CDP userAgentMetadata. A debugger override without them empties navigator.userAgentData. */
  metadata: object;
}

// Chromium hands out canonical URLs, so a pattern is enough and nothing is parsed on the request path.
const LOGIN_URL = /^(?:https?|wss?):\/\/accounts\.(?:google|youtube)\.com(?::\d+)?\//;
export const isLoginUrl = (url: string | undefined): boolean => LOGIN_URL.test(url ?? '');

export function nameInUserAgent(plain: string, version: string): string {
  return plain.replace(' Chrome/', ` Lair/${version} Chrome/`);
}

const agents = new WeakMap<Session, LoginUserAgent>();
/** session-runtime.ts sets the values while its handlers are installed. Pages of other sessions are left alone. */
export function setLoginUserAgent(ses: Session, agent: LoginUserAgent | null): void {
  if (agent) agents.set(ses, agent); else agents.delete(ses);
}

/** A navigation goes by its destination. Everything else goes by the page that sends it. */
function sentByLogin(details: OnBeforeSendHeadersListenerDetails): boolean {
  if (details.resourceType === 'mainFrame') return isLoginUrl(details.url);
  let frame: WebFrameMain | null | undefined;
  let top: string | undefined;
  let framed = false;
  try {
    frame = details.frame;
    framed = Boolean(frame?.parent);
    top = frame?.top?.url ?? details.webContents?.mainFrame.url;
  } catch { /* The page is closing. */ }
  // A page being left still sends records after the next page has committed, with only its referrer to tell.
  // A sign-in frame inside another page keeps that page's value, as its navigator.userAgent does.
  return isLoginUrl(top) || (!framed && isLoginUrl(details.referrer));
}

/** Correct the User-Agent header both ways. The page value changes after a navigation has sent its first request. Returns whether it changed. */
export function matchRequestUserAgent(details: OnBeforeSendHeadersListenerDetails, agent: LoginUserAgent): boolean {
  const headers = details.requestHeaders;
  const sent = headers['User-Agent'];
  if (sent !== agent.plain && sent !== agent.named) return false;
  const wanted = sentByLogin(details) ? agent.named : agent.plain;
  if (sent === wanted) return false;
  headers['User-Agent'] = wanted;
  return true;
}

/**
 * Keep navigator.userAgent of one page in step with its address. opened marks a page created by window.open:
 * Chromium ignores the page value there, so only a debugger override reaches it.
 */
export function followLoginUserAgent(contents: WebContents, opened: boolean): void {
  /** The value a debugger override holds over the page value, if any. */
  let covered: string | null = null;
  const cover = (agent: LoginUserAgent, value: string | null): void => {
    if (!contents.debugger.isAttached()) return;
    covered = value;
    contents.debugger.sendCommand('Emulation.setUserAgentOverride', value ? { userAgent: value, userAgentMetadata: agent.metadata } : { userAgent: '' })
      .catch(() => undefined);
  };
  const coverOpened = (agent: LoginUserAgent, login: boolean): void => {
    if (login !== (covered !== null)) cover(agent, login ? agent.named : null);
  };
  contents.debugger.on('detach', () => { covered = null; });
  contents.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument) return;
    const agent = agents.get(contents.session);
    if (!agent) return;
    const login = isLoginUrl(details.url);
    if (opened) { coverOpened(agent, login); return; }
    // Change the page value only here. Changing it later, e.g. during a redirect, makes Chromium reload and drop the navigation.
    const named = contents.getUserAgent() === agent.named;
    if (login !== named) contents.setUserAgent(login ? agent.named : agent.plain);
    if (covered !== null) cover(agent, null);
  });
  contents.on('will-redirect', details => {
    if (!details.isMainFrame) return;
    const agent = agents.get(contents.session);
    if (!agent) return;
    const login = isLoginUrl(details.url);
    if (opened) { coverOpened(agent, login); return; }
    const named = contents.getUserAgent() === agent.named;
    if (login === (covered === null ? named : covered === agent.named)) return;
    // Until the next navigation starts, a redirect that changes sides is covered by the debugger.
    cover(agent, login === named ? null : login ? agent.named : agent.plain);
  });
}
