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

// Chromium derives platformVersion on Windows from the system in a way Node cannot repeat, so the first secure page tells it.
// An isolated world keeps the page from answering in its place.
let windowsVersion = '';
const WINDOWS_VERSION = "navigator.userAgentData?.getHighEntropyValues(['platformVersion']).then(data => data.platformVersion)";
const ISOLATED_WORLD = 1107;

const agents = new WeakMap<Session, LoginUserAgent>();
/** session-runtime.ts sets the values. They stay for pages that outlive its handlers, e.g. a task tab. */
export function setLoginUserAgent(ses: Session, agent: LoginUserAgent): void {
  agents.set(ses, agent);
}

/** Origin each page last navigated to outside sign-in, '' after one into it. */
const headedOut = new WeakMap<WebContents, string>();

/** A navigation goes by its destination. Everything else goes by the page that sends it. */
function sentByLogin(details: OnBeforeSendHeadersListenerDetails): boolean {
  const contents = details.webContents;
  if (details.resourceType === 'mainFrame') {
    const login = isLoginUrl(details.url);
    if (contents) headedOut.set(contents, login ? '' : /^[a-z]+:\/\/[^/]*\//.exec(details.url)?.[0] ?? '');
    return login;
  }
  // After leaving sign-in, the next page's first requests can arrive while the frame still reports the sign-in address.
  const next = contents && headedOut.get(contents);
  if (next && details.referrer.startsWith(next)) return false;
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
    const metadata = windowsVersion ? { ...agent.metadata, platformVersion: windowsVersion } : agent.metadata;
    contents.debugger.sendCommand('Emulation.setUserAgentOverride', value ? { userAgent: value, userAgentMetadata: metadata } : { userAgent: '' })
      .catch(() => undefined);
  };
  /** Bring the page value to an address with the debugger, leaving the tab value alone. A window.open page never has a tab value. */
  const match = (agent: LoginUserAgent, url: string): void => {
    const login = isLoginUrl(url);
    const named = contents.getUserAgent() === agent.named;
    if (login === (covered === null ? named : covered === agent.named)) return;
    cover(agent, login === named ? null : login ? agent.named : agent.plain);
  };
  contents.debugger.on('detach', () => { covered = null; });
  if (process.platform === 'win32') contents.on('did-finish-load', () => {
    if (windowsVersion || covered !== null) return;
    contents.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: WINDOWS_VERSION }])
      .then(version => { if (typeof version === 'string') windowsVersion = version; }).catch(() => undefined);
  });
  contents.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument) return;
    const agent = agents.get(contents.session);
    if (!agent) return;
    if (opened) { match(agent, details.url); return; }
    // Change the page value only here. Changing it later, e.g. during a redirect, makes Chromium reload and drop the navigation.
    const login = isLoginUrl(details.url);
    if (login !== (contents.getUserAgent() === agent.named)) contents.setUserAgent(login ? agent.named : agent.plain);
    if (covered !== null) cover(agent, null);
  });
  // Until the next navigation starts, a redirect that changes sides is covered by the debugger.
  // Chromium holds the command until the new document commits, so that document's earliest script can still read the old value.
  contents.on('will-redirect', details => {
    const agent = agents.get(contents.session);
    if (agent && details.isMainFrame) match(agent, details.url);
  });
  // A blocked or stopped navigation, a download and an empty reply leave the page where it was, with the value already switched.
  contents.on('did-stop-loading', () => {
    const agent = agents.get(contents.session);
    if (agent && !contents.isLoadingMainFrame()) match(agent, contents.getURL());
  });
}
