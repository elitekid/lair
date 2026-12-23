// AI screen handlers for browser tab actions browser-pin, browser-mute, browser-move, browser-duplicate, browser-reopen and browser-keep.
// Commands live in src/shared/screen-ai-commands.ts. As in browser-close in screen-ai-browser.ts, check only user tabs without ownerSessionId in the caller's project
// against the list immediately before execution without restoring saved tabs. Mutations preview target checks before approval and repeat them on execution.
// Share caller and user tab checks with screen-ai-browser.ts. Report confirmed pin, mute, keep and zoom values from the latest list after applying changes.
import type { PreviewTab } from '../shared/contracts.js';
import { PREVIEW_SITE_PERMISSION_KINDS, type PreviewSitePermissionKind } from '../shared/preview-tab.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { browserFailed, callerOf, currentTabs, humanTab, listedTab, originText, tabState, type Caller } from './screen-ai-browser.js';
import { previewBridge } from './browser-bridge.js';
import { aiFindResult } from './browser-find.js';
import { duplicateTabForAi, findInTabForAi, keepTabForAi, moveTabForAi, muteTabForAi, pinTabForAi, reopenTabForAi, zoomTabForAi } from './browser-panel.js';
import { notifyBrowserManaged } from './browser-manage-sync.js';
import { siteSource } from './browser-site-permission.js';
import { vaultSource } from './browser-vault.js';
import { t as appText } from '../shared/i18n/app-actions.js';
import { bilingual } from './keyed-text.js';
import { cut, done, edgeOrigin, fail, invalid, isFailure, isPreview, num, pageOffset, pagedData, previewDone, shown, str, type Failure, type Handler, type HandlerContext, st, sk } from './screen-ai-result.js';

const INDEX_MAX = 999;

/** Validate the caller and user tab in its project. */
async function callerTab(args: Parameters<Handler>[0], context: HandlerContext | undefined): Promise<{ tab: PreviewTab; caller: Caller } | Failure> {
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = await humanTab(str(args, 'tabId'), caller);
  return isFailure(tab) ? tab : { tab, caller };
}

/** On failure, look up the tab again. Include the original reason only if still shared with this conversation. Otherwise use fixed text to prevent partial URL disclosure. */
const tabFailed = async (found: { tab: PreviewTab; caller: Caller }, reason: unknown): Promise<Failure> => {
  const fixed = fail('failed', st('appActions.screen.browserTabActionFailed'));
  try {
    const tabs = await currentTabs(found.caller.target.key);
    if (isFailure(tabs)) return fixed;
    const latest = tabs.find(item => item.id === found.tab.id);
    return latest && (latest.sharedSessionId === found.caller.sessionId || latest.ownerSessionId === found.caller.sessionId) ? browserFailed(reason) : fixed;
  } catch {
    return fixed;
  }
};

/** Is this tab shared with the conversation? browser-find searches only shared tabs. */
const findable = (tab: PreviewTab, caller: Caller): boolean => tab.sharedSessionId === caller.sessionId;

type TabStateField = keyof ReturnType<typeof tabState>;

/**
 * The bridge returns no updated value. Look up the tab once in the latest list without restoring saved tabs and report the confirmed field.
 * Never infer values such as zoom steps from arguments. If listing fails or the tab disappears, return done without a value since the write succeeded.
 */
async function settled(tab: PreviewTab, key: string, field: TabStateField): Promise<ReturnType<typeof done>> {
  const tabs = await currentTabs(key);
  if (isFailure(tabs)) return done();
  const latest = tabs.find(item => item.id === tab.id && item.projectKey === key);
  return latest ? done({ [field]: tabState(latest)[field] }) : done();
}

export const browserPin: Handler = async (args, _pane, context) => {
  const on = args.on;
  if (typeof on !== 'boolean') return invalid('on');
  const found = await callerTab(args, context);
  if (isFailure(found)) return found;
  if (isPreview(args)) return previewDone(browserText(on ? 'browser.tabs.aiPin' : 'browser.tabs.aiUnpin', { origin: originText(found.tab.url) }));
  try { await pinTabForAi(found.tab, on); } catch (reason) { return await tabFailed(found, reason); }
  return await settled(found.tab, found.caller.target.key, 'pinned');
};

export const browserMute: Handler = async (args, _pane, context) => {
  const on = args.on;
  if (typeof on !== 'boolean') return invalid('on');
  const found = await callerTab(args, context);
  if (isFailure(found)) return found;
  if (isPreview(args)) return previewDone(browserText(on ? 'browser.tabs.aiMute' : 'browser.tabs.aiUnmute', { origin: originText(found.tab.url) }));
  try { await muteTabForAi(found.tab, on); } catch (reason) { return await tabFailed(found, reason); }
  return await settled(found.tab, found.caller.target.key, 'muted');
};

/**
 * Toggle retention of an agent tab after the request ends. Retention applies only to agent tabs,
 * so unlike user-only commands require ownerSessionId to match the caller. Check immediately before execution without restoring saved tabs.
 */
export const browserKeep: Handler = async (args, _pane, context) => {
  const on = args.on;
  if (typeof on !== 'boolean') return invalid('on');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tabId = str(args, 'tabId');
  if (!tabId) return invalid('tabId');
  let tab: PreviewTab | undefined;
  try { tab = listedTab(await previewBridge()!.tabs(caller.target.key, { restore: false }), tabId, caller.target.key); } catch (reason) { return browserFailed(reason); }
  if (!tab) return fail('failed', sk('browser.tabs.aiKeepGone'));
  if (tab.ownerSessionId !== caller.sessionId) return fail('failed', sk('browser.tabs.aiKeepNotOwn'));
  if (isPreview(args)) return previewDone(browserText(on ? 'browser.tabs.aiKeep' : 'browser.tabs.aiUnkeep', { origin: originText(tab.url) }));
  try { await keepTabForAi(tab, on); } catch (reason) { return browserFailed(reason); }
  return await settled(tab, caller.target.key, 'keep');
};

export const browserMove: Handler = async (args, _pane, context) => {
  const index = num(args, 'index');
  if (index === undefined || !Number.isInteger(index) || index < 0 || index > INDEX_MAX) return invalid('index');
  const found = await callerTab(args, context);
  if (isFailure(found)) return found;
  if (isPreview(args)) return previewDone(browserText('browser.tabs.aiMove', { origin: originText(found.tab.url), n: index + 1 }));
  try { await moveTabForAi(found.tab, index); return done(); } catch (reason) { return await tabFailed(found, reason); }
};

export const browserDuplicate: Handler = async (args, _pane, context) => {
  const found = await callerTab(args, context);
  if (isFailure(found)) return found;
  if (isPreview(args)) return previewDone(browserText('browser.tabs.aiDuplicate', { origin: originText(found.tab.url) }));
  try { return done({ tabId: cut((await duplicateTabForAi(found.tab)).id, 200) }); } catch (reason) { return await tabFailed(found, reason); }
};

/** Adjust user tab zoom by one step or reset to 100% via the same bridge call as panel controls. */
export const browserZoom: Handler = async (args, _pane, context) => {
  const step = str(args, 'step');
  if (step !== 'in' && step !== 'out' && step !== 'reset') return invalid('step');
  const found = await callerTab(args, context);
  if (isFailure(found)) return found;
  if (isPreview(args)) return previewDone(browserText(step === 'in' ? 'browser.zoom.aiIn' : step === 'out' ? 'browser.zoom.aiOut' : 'browser.zoom.aiReset', { origin: originText(found.tab.url) }));
  try { await zoomTabForAi(found.tab, step); } catch (reason) { return await tabFailed(found, reason); }
  return await settled(found.tab, found.caller.target.key, 'zoom');
};

/**
 * Find text in a user tab. Mirror text and counts in the visible find bar or search a running hidden tab without opening the panel.
 * Desktop rejects suspended, closed or agent-operated tabs. Empty text ends search. With next, move forward or backward through the same query.
 * For delayed results, return pending and findId. Read final values via browser-find-result.
 */
export const browserFind: Handler = async (args, _pane, context) => {
  const text = str(args, 'text') ?? '';
  if (args.forward !== undefined && typeof args.forward !== 'boolean') return invalid('forward');
  if (args.next !== undefined && typeof args.next !== 'boolean') return invalid('next');
  const forward = args.forward !== false;
  const next = args.next === true;
  const found = await callerTab(args, context);
  if (isFailure(found)) return found;
  // Match counts reveal content. Reject tabs unshared with this conversation before preview.
  const notFindable = () => fail('failed', st('appActions.screen.browserFindNotShared'));
  if (!findable(found.tab, found.caller)) return notFindable();
  const origin = originText(found.tab.url);
  if (isPreview(args)) return previewDone(text ? browserText('browser.find.aiFind', { origin, text: shown(text, 60) }) : browserText('browser.find.aiStop', { origin }));
  try {
    const result = await findInTabForAi(found.tab, text, forward, next, found.caller.sessionId);
    // Pending replies omit counts. Reuse verified tab metadata to meet the 1.5 second initial deadline. browser-find-result checks the latest list.
    if (text && result && !result.found) return done({ pending: true, findId: result.findId });
    // Sharing may have ended while waiting. Recheck the latest list and fail without counts if revoked.
    if (!await stillFindable(found)) return notFindable();
    if (!text) return done({ stopped: true });
    if (!result) return fail('failed', st('appActions.screen.browserTabActionFailed'));
    return result.found ? done({ matches: result.found.matches, active: result.found.active }) : done({ pending: true, findId: result.findId });
  } catch (reason) { return await tabFailed(found, reason); }
};

/** Is the tab still shared with this conversation in the latest list without restoring saved tabs? */
async function stillFindable(found: { tab: PreviewTab; caller: Caller }): Promise<boolean> {
  const tabs = await currentTabs(found.caller.target.key);
  if (isFailure(tabs)) return false;
  const again = tabs.find(item => item.id === found.tab.id && item.projectKey === found.caller.target.key);
  return Boolean(again && findable(again, found.caller));
}

/**
 * Read final matches and active values for a pending browser-find only for searches started by this conversation in that tab.
 * Fail on revoked access, tab closure or replacement, navigation, superseding searches or expired retention. Return pending if still waiting.
 */
export const browserFindResult: Handler = async (args, _pane, context) => {
  const findId = str(args, 'findId');
  if (!findId) return invalid('findId');
  const found = await callerTab(args, context);
  if (isFailure(found)) return found;
  if (!findable(found.tab, found.caller)) return fail('failed', st('appActions.screen.browserFindNotShared'));
  // Check latest URL and loading state too. Never return stale counts or positions after navigation or reload.
  const result = aiFindResult(found.tab, findId, found.caller.sessionId);
  if (!result) return fail('failed', sk('browser.find.aiResultGone'));
  if (result.state === 'failed') return fail('failed', st('appActions.screen.browserTabActionFailed'));
  return result.state === 'pending' ? done({ pending: true, findId }) : done({ matches: result.matches, active: result.active });
};

/** Read site device permissions remembered in project storage. Changes and deletion are user-only with no command here. */
export const browserSitePermissions: Handler = async (args, _pane, context) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = siteSource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  const list = await source.list().catch((reason: unknown) => browserFailed(reason));
  if (isFailure(list)) return list;
  const entries = list.map(item => ({ origin: shown(edgeOrigin(item.origin), 200), kind: item.kind, value: item.value }));
  const data = pagedData('permissions', entries, offset, { total: entries.length });
  return data ? done(data) : fail('failed', st('appActions.screen.readFailed'));
};

/**
 * Forget one stored site device allow or block decision so the next request prompts again.
 * Use the same removal call as the permission table. The user decides on the prompt card. removed indicates prior presence in the list.
 */
export const browserSitePermissionForget: Handler = async (args, _pane, context) => {
  const origin = str(args, 'origin')?.trim();
  if (!origin) return invalid('origin');
  const kind = (PREVIEW_SITE_PERMISSION_KINDS as readonly string[]).find(item => item === str(args, 'permission'));
  if (!kind) return invalid('permission');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = siteSource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  if (isPreview(args)) return previewDone(browserText('browser.site.aiForget', { origin: shown(edgeOrigin(origin), 200), kind }));
  try {
    const removed = (await source.list()).some(item => item.origin === origin && item.kind === kind);
    await source.remove(origin, kind as PreviewSitePermissionKind);
    // Refresh the open permission table as after a user action.
    notifyBrowserManaged({ kind: 'site', key: caller.target.key });
    return done({ origin: shown(edgeOrigin(origin), 200), kind, removed });
  } catch (reason) { return browserFailed(reason); }
};

/**
 * Remove one never-save origin to offer saving again on next login.
 * Use the UI removal button's forget call. Only the user's response can save. Reject unlisted origins.
 */
export const browserVaultForget: Handler = async (args, _pane, context) => {
  const origin = str(args, 'origin')?.trim();
  if (!origin) return invalid('origin');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = vaultSource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  try {
    const list = await source.list();
    if (!list.never.includes(origin)) return fail('failed', sk('browser.library.reason.gone'));
    if (isPreview(args)) return previewDone(browserText('browser.vault.aiForget', { origin: shown(edgeOrigin(origin), 200) }));
    await source.forget([origin]);
    // forget returns no value and may silently fail to persist. Report failure if the refreshed list still includes the origin.
    const after = await source.list();
    if (after.never.includes(origin)) return fail('failed', sk('browser.vault.failed', bilingual('reason', language => browserText.in(language, 'browser.library.reason.not-allowed'))));
    // Refresh the open library list as after a user action.
    notifyBrowserManaged({ kind: 'vault', key: caller.target.key });
    return done();
  } catch (reason) { return browserFailed(reason); }
};

/** Reopen the most recently closed user tab in the caller's project using browser-open targeting. */
export const browserReopen: Handler = async (args, _pane, context) => {
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  if (isPreview(args)) return previewDone(browserText('browser.tabs.aiReopen'));
  try {
    const tab = await reopenTabForAi(caller.target);
    return tab ? done({ tabId: cut(tab.id, 200) }) : fail('failed', sk('browser.tabs.noClosed'));
  } catch { return fail('failed', st('appActions.screen.browserReopenFailed')); }
};
