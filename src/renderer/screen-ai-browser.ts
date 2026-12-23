// Handle AI screen commands for user browser tabs defined in src/shared/screen-ai-commands.ts.
// Target the calling conversation's project using the browser panel's projectKey calculation. Listing never restores saved tabs. Before approval, invoke mutations once
// with preview for side-effect-free target validation and summary. Repeat the same validation at execution.
import type { PreviewTab } from '../shared/contracts.js';
import type { ChromeBridgeTab } from '../shared/browser-chrome.js';
import type { PreviewNavEntry, PreviewNavHistory } from '../shared/preview-bridge.js';
import { NAV_HISTORY_LIMIT } from '../shared/preview-bridge.js';
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_EDGE_MARK } from '../shared/app-action-wire.js';
import { t } from '../shared/i18n/app-actions.js';
import { hostTabId, isHostTabId, mixedBridge, previewBridge } from './browser-bridge.js';
import { browserAvailable, clearDataForAi, closeTabForAi, navigateTabForAi, openHumanTabForAi } from './browser-panel.js';
import { targetOfFolder, type Target } from './browser-target.js';
import { projectOf } from './projects.js';
import { bytes, done, fail, invalid, isFailure, isPreview, num, pageOffset, pagedData, previewDone, shown, reasonArgs, str, type Failure, type Handler, type HandlerContext, st } from './screen-ai-result.js';
import { app } from './state.js';
import { basename } from './util.js';

const NAV_ACTIONS = ['back', 'forward', 'reload', 'stop'] as const;
type NavAction = typeof NAV_ACTIONS[number];
type NavTarget = { url: string } | { action: NavAction };

export const browserFailed = (reason: unknown): Failure => fail('failed', st('appActions.screen.browserFailed', reasonArgs(reason, 120)));

/** URL scheme, host and port or empty on parse failure. */
function originOf(url: string): string {
  try { const parsed = new URL(url); return parsed.host ? `${parsed.protocol}//${parsed.host}` : ''; } catch { return ''; }
}
/**
 * Mark omitted parts of origins in results and summaries. Extract from original URL text before normalization.
 * Preserve case and explicit default ports to match substrings of registered values.
 * Authority after 'scheme://' ends before '/', '\', '?' or '#'. HTTP(S) parsers treat backslashes as slashes starting a path.
 * Ignoring backslashes could expose paths in origins or misread a path's '@' as user info and display the wrong site.
 * Use raw host text after the last authority '@'. Mark omissions after the scheme delimiter whenever '@' occurs, even if username equals host.
 * Use raw text if its lowercase matches parsed host or the parsed port is empty and raw text starts with 'hostname:' for an explicit default port.
 * Otherwise mark both sides of parsed protocol and host for unmatched patterns or parser changes such as surrounding whitespace, tabs, international domains or percent encoding.
 */
function originShown(url: string): string {
  if (!originOf(url)) return '';
  const parsed = new URL(url);
  const match = /^([a-z][a-z0-9+.-]*:)[/\\]{2}([^/\\?#]*)/i.exec(url);
  if (match) {
    const authority = match[2];
    const at = authority.lastIndexOf('@');
    const literal = authority.slice(at + 1);
    const lower = literal.toLowerCase();
    if (lower === parsed.host || (parsed.port === '' && lower.startsWith(parsed.hostname + ':'))) {
      return match[1] + '//' + (at >= 0 ? SCREEN_EDGE_MARK : '') + literal + SCREEN_EDGE_MARK;
    }
  }
  return parsed.protocol + '//' + SCREEN_EDGE_MARK + parsed.host + SCREEN_EDGE_MARK;
}
export const originText = (url: string): string => originShown(url) || t('appActions.screen.browserNoOrigin');

/** Accept only user-openable HTTP(S) and schemeless URLs. The opener normalizes local addresses such as localhost:3000. Reject all other schemes. */
function openableUrl(raw: string | undefined): string | null {
  const url = raw?.trim();
  if (!url || url.includes('\0')) return null;
  if (/^https?:\/\//i.test(url)) return url;
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:javascript|data|file|about|blob|chrome|view-source|vbscript|mailto|tel):)/i.test(url) ? null : url;
}

export interface Caller { sessionId: string; target: Target }

/** Derive the browser group from the caller's project. Fail for missing conversation or project folder or unavailable browser in this window. */
export function callerOf(context: HandlerContext | undefined): Caller | Failure {
  const summary = context?.sessionId ? app.snapshot?.sessions.find(item => item.id === context.sessionId) : undefined;
  if (!summary?.projectPath) return fail('failed', st('appActions.screen.callerGone'));
  const target = targetOfFolder(summary.projectPath);
  if (!target.key) return fail('failed', st('appActions.screen.callerGone'));
  if (!browserAvailable() || !previewBridge()) return fail('failed', st('appActions.screen.browserUnavailable'));
  return { sessionId: summary.id, target };
}

/** Use only current tabs. Never restore saved-only tabs. */
export async function currentTabs(key: string): Promise<PreviewTab[] | Failure> {
  try { return await previewBridge()!.tabs(key, { restore: false }); } catch (reason) { return browserFailed(reason); }
}

/**
 * Find this project's tab by ID. Mixed bridges prefix remote tabs with 'host:' while AI results such as browser_open return original IDs.
 * On an exact miss retry once with the prefix so bare IDs can reveal tabs.
 */
export function listedTab(tabs: readonly PreviewTab[], tabId: string, key: string): PreviewTab | undefined {
  const exact = tabs.find(item => item.id === tabId && item.projectKey === key);
  if (exact || !mixedBridge() || isHostTabId(tabId)) return exact;
  const prefixed = hostTabId(tabId);
  return tabs.find(item => item.id === prefixed && item.projectKey === key);
}

/** Allow user tabs with the same projectKey or AI tabs opened by the caller itself, as users can manage AI tabs. Reject other conversations' AI tabs. Check the list immediately before execution. */
export async function humanTab(tabId: string | undefined, caller: Caller): Promise<PreviewTab | Failure> {
  if (!tabId) return invalid('tabId');
  const tabs = await currentTabs(caller.target.key);
  if (isFailure(tabs)) return tabs;
  const tab = listedTab(tabs, tabId, caller.target.key);
  if (!tab) return tabGone(tabs, caller, item => !item.ownerSessionId || item.ownerSessionId === caller.sessionId);
  if (tab.ownerSessionId && tab.ownerSessionId !== caller.sessionId) return fail('failed', st('appActions.screen.browserAiTab'));
  return tab;
}

/**
 * On a missing tab, include usable tabs for this command from the freshly read caller project list in browser-tabs format.
 * If truncated, nextOffset indexes the full list for direct use with screen.browser-tabs.
 */
export function tabGone(tabs: readonly PreviewTab[], caller: Caller, usable: (tab: PreviewTab) => boolean = () => true): Failure {
  const listed = tabs.filter(item => item.projectKey === caller.target.key && usable(item));
  const base = { total: listed.length, lookupAction: 'screen.browser-tabs' };
  const page = pagedData('tabs', listed.map(item => tabEntry(item, caller.sessionId)), 0, base);
  const next = page ? page.nextOffset : 0;
  const data = { ...(page ?? base), ...(typeof next === 'number' && listed[next] ? { nextOffset: tabs.indexOf(listed[next]) } : {}) };
  return fail('failed', st('appActions.screen.browserTabGone'), data);
}

/** Tab row values include pin, mute, retain and zoom. Default absent flags to false and zoom to 1. Return confirmed writes in the same form. */
export function tabState(tab: PreviewTab): { pinned: boolean; muted: boolean; keep: boolean; zoom: number } {
  return { pinned: tab.pinned === true, muted: tab.muted === true, keep: tab.keep === true, zoom: typeof tab.zoom === 'number' && Number.isFinite(tab.zoom) ? tab.zoom : 1 };
}

function tabEntry(tab: PreviewTab, sessionId: string) {
  const kind = tab.ownerSessionId ? (tab.ownerSessionId === sessionId ? 'this-chat' : 'other-chat') : 'human';
  const shared = kind === 'human' && tab.sharedSessionId === sessionId;
  const base = { tabId: tab.id, kind, shared, loading: tab.loading, ...tabState(tab) };
  // Show titles, URLs and downloads only for this conversation's tabs and user tabs shared with it. Expose only origins elsewhere.
  if (kind !== 'this-chat' && !shared) return { ...base, origin: originShown(tab.url) };
  const { download, permission, blocked } = tab;
  return {
    ...base, title: shown(tab.title, 100), url: shown(tab.url, 300),
    ...(permission ? { permission: { id: permission.id, origin: shown(permission.origin, 300), kinds: permission.kinds } } : {}),
    ...(blocked ? { blocked: { id: blocked.id, origin: shown(blocked.origin, 300) } } : {}),
    ...(download ? { download: { name: shown(download.name, 100), state: download.state, ...(download.path ? { path: shown(download.path, 300) } : {}) } } : {}),
  };
}

/** List Chrome extension tabs or return an empty list for absent, unsupported or unreadable bridges. */
export async function chromeTabs(caller: Caller): Promise<ChromeBridgeTab[]> {
  const chrome = previewBridge()?.chrome;
  if (!chrome) return [];
  try {
    const state = await chrome.state();
    if (state.status === 'unavailable') return [];
    const owned = state.tabs.filter(tab => tab.agentSessionId === caller.sessionId && tab.agentProjectHash);
    if (!owned.length) return state.tabs;
    // Compare the project fingerprint desktop appends to the conversation ID without sending paths to the extension.
    const hash = async (key: string) => {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
      return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    };
    const project = await hash(caller.target.key);
    let root: string | undefined;
    if (owned.some(tab => tab.transferred && tab.agentProjectHash !== project)) {
      const reserve = (await window.lair.sessionState(caller.sessionId, 1)).session?.chatFolder;
      if (reserve?.made && reserve.path === caller.target.key) root = await hash(reserve.root);
    }
    return state.tabs.filter(tab => tab.agentSessionId !== caller.sessionId || !tab.agentProjectHash
      || tab.agentProjectHash === project || (tab.transferred && tab.agentProjectHash === root));
  } catch { return []; }
}

/** Chrome rows expose titles and URLs only for AI tabs opened by this conversation. Show only origins for other conversations and user tabs. */
function chromeEntry(tab: ChromeBridgeTab, sessionId: string) {
  const kind = tab.agentSessionId ? (tab.agentSessionId === sessionId ? 'this-chat' : 'other-chat') : 'human';
  const base = { tabId: tab.id, kind, chrome: true };
  if (kind !== 'this-chat') return { ...base, origin: originShown(tab.url) };
  return { ...base, title: shown(tab.title, 100), url: shown(tab.url, 300) };
}

export const browserTabs: Handler = async (args, _pane, context) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tabs = await currentTabs(caller.target.key);
  if (isFailure(tabs)) return tabs;
  const entries = [...tabs.map(tab => tabEntry(tab, caller.sessionId)), ...(await chromeTabs(caller)).map(tab => chromeEntry(tab, caller.sessionId))];
  const data = pagedData('tabs', entries, offset, { total: entries.length, note: t('appActions.screen.browserTabsNote') });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

export const browserOpen: Handler = async (args, _pane, context) => {
  const url = openableUrl(str(args, 'url'));
  if (!url) return fail('failed', st('appActions.screen.browserUrlInvalid'));
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  if (isPreview(args)) return previewDone(t('appActions.screen.browserOpenSummary', { origin: originShown(url) || shown(url, 100) }));
  try { return done({ tabId: (await openHumanTabForAi(caller.target, url)).id }); } catch (reason) { return browserFailed(reason); }
};

/** Back and forward history offset limit matches the UI menu. Require nonzero integers. */
const validHistoryOffset = (offset: number | undefined): offset is number => offset !== undefined && Number.isInteger(offset) && offset !== 0 && Math.abs(offset) <= NAV_HISTORY_LIMIT;

/** Action 'history' with offset navigates to a user tab history entry. Local tabs only, unavailable without the bridge method. */
async function navigateHistory(args: Parameters<Handler>[0], context: HandlerContext | undefined, offset: number): ReturnType<Handler> {
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = await humanTab(str(args, 'tabId'), caller);
  if (isFailure(tab)) return tab;
  const bridge = previewBridge();
  if (!bridge?.navigateHistory || isHostTabId(tab.id)) return fail('failed', st('appActions.screen.browserUnavailable'));
  if (isPreview(args)) return previewDone(t('appActions.screen.browserNavigateActionSummary', { origin: originText(tab.url), action: `history ${offset}` }));
  try { await bridge.navigateHistory(tab.id, offset); return done(); } catch (reason) { return browserFailed(reason); }
}

/**
 * Read user tab history. Expose titles and URLs only for tabs shared with this conversation, otherwise only origins.
 * Flatten back entries nearest first followed by forward entries. Include up to 3000 bytes from zero-based offset and provide nextOffset if more remain.
 */
export const browserNavHistory: Handler = async (args, _pane, context) => {
  const start = pageOffset(args);
  if (start === undefined) return invalid('offset');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = await humanTab(str(args, 'tabId'), caller);
  if (isFailure(tab)) return tab;
  const bridge = previewBridge();
  if (!bridge?.navHistory || isHostTabId(tab.id)) return fail('failed', st('appActions.screen.browserUnavailable'));
  let history: PreviewNavHistory;
  try { history = await bridge.navHistory(tab.id); } catch (reason) { return browserFailed(reason); }
  // Recheck sharing on the current tab after waiting for history since access may have been revoked. Return the missing-tab error if gone.
  const current = await humanTab(tab.id, caller);
  if (isFailure(current)) return current;
  const open = current.sharedSessionId === caller.sessionId || current.ownerSessionId === caller.sessionId;
  const entry = (item: PreviewNavEntry) => ({ offset: item.offset, ...(open ? { title: shown(item.title, 80), url: shown(item.url, 150) } : { origin: originShown(item.url) }) });
  const all = [...history.back, ...history.forward];
  const data = { tabId: tab.id, back: [] as unknown[], forward: [] as unknown[] };
  let budget = SCREEN_COMMAND_DATA_MAX_BYTES - bytes({ ...data, total: all.length, nextOffset: Number.MAX_SAFE_INTEGER });
  let next = start;
  for (; next < all.length; next++) {
    const item = entry(all[next]);
    const size = bytes(item) + 1;
    if (size > budget) break;
    budget -= size;
    (next < history.back.length ? data.back : data.forward).push(item);
  }
  if (next < all.length && next === start) return fail('failed', st('appActions.screen.readFailed'));
  return done({ ...data, total: all.length, ...(next < all.length ? { nextOffset: next } : {}) });
};

export const browserNavigate: Handler = async (args, _pane, context) => {
  const rawUrl = str(args, 'url');
  const action = str(args, 'action');
  const offset = num(args, 'offset');
  if ((rawUrl === undefined) === (action === undefined)) return fail('failed', st('appActions.screen.browserNavArgs'));
  if (action === 'history') return validHistoryOffset(offset) ? navigateHistory(args, context, offset) : invalid('offset');
  if (offset !== undefined) return fail('failed', st('appActions.screen.browserNavArgs'));
  let target: NavTarget;
  if (rawUrl !== undefined) {
    const url = openableUrl(rawUrl);
    if (!url) return fail('failed', st('appActions.screen.browserUrlInvalid'));
    target = { url };
  } else {
    if (!(NAV_ACTIONS as readonly string[]).includes(action!)) return invalid('action');
    target = { action: action as NavAction };
  }
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = await humanTab(str(args, 'tabId'), caller);
  if (isFailure(tab)) return tab;
  if (isPreview(args)) {
    const origin = originText(tab.url);
    return previewDone('url' in target
      ? t('appActions.screen.browserNavigateUrlSummary', { origin, to: originShown(target.url) || shown(target.url, 100) })
      : t('appActions.screen.browserNavigateActionSummary', { origin, action: target.action }));
  }
  try { await navigateTabForAi(tab, target); return done(); } catch (reason) { return browserFailed(reason); }
};

export const browserClose: Handler = async (args, _pane, context) => {
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = await humanTab(str(args, 'tabId'), caller);
  if (isFailure(tab)) return tab;
  if (isPreview(args)) return previewDone(t('appActions.screen.browserCloseSummary', { origin: originText(tab.url) }));
  try { await closeTabForAi(tab); return done(); } catch (reason) { return browserFailed(reason); }
};

export const browserClearData: Handler = async (args, _pane, context) => {
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  if (isPreview(args)) {
    const tabs = await currentTabs(caller.target.key);
    if (isFailure(tabs)) return tabs;
    return previewDone(t('appActions.screen.browserClearSummary', { project: projectOf(caller.target.key)?.name ?? (basename(caller.target.key) || caller.target.key), count: tabs.length }));
  }
  // The approval card provides confirmation. Never open a separate user confirmation dialog.
  try { await clearDataForAi(caller.target.key); return done(); } catch (reason) { return browserFailed(reason); }
};
