import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';
import type { IpcRegister } from '../ipc-register';
import type { BuiltAttachment, BuiltAttachmentRunner } from '../file-input';
import type { GuestConnection } from '../remote-guest';
import type { PageContext } from '../targets/window-registry';
import type { Snapshot } from '../../shared/contracts';
import { NAV_HISTORY_LIMIT } from '../../shared/preview-bridge';
import { localizeBrowserInputError, redactUrl, type PreviewBrowser, type PreviewPlacement } from '../preview-browser';
import { attachTabCopy, createTabCopies, type TabCopies } from './tab-copy';
import { codeInput, profileInput, profileFillInput, importInput, strings } from '../browser-app-actions';
import { t } from '../../shared/i18n/desktop';
import { t as tBrowser } from '../../shared/i18n/desktop-browser';
import {
  PREVIEW_BOOKMARK_ACTIONS, PREVIEW_DOWNLOAD_ACTIONS, PREVIEW_HISTORY_RANGES, PREVIEW_HISTORY_WHO, PREVIEW_PAGE_MENU_ITEMS, PREVIEW_SITE_PERMISSION_KINDS,
  type PreviewBookmarkAction, type PreviewHistoryDeleteTarget, type PreviewHistoryQuery,
} from '../../shared/preview-tab';

// Host and guest preview browsers share IPC channels. Register only once even on repeated calls.
// The main process provides a trusted registrar and browser lookup for the sending page.
export interface BrowserIpcDeps {
  ipc: Pick<IpcRegister, 'handle' | 'on' | 'remote'>;
  /** Attach text from a local window's tab copy to a local conversation via file-input.ts. */
  attachBuilt: BuiltAttachmentRunner;
  /** Bind text from a connected computer window to its target connection and attach to the host conversation via guest-mode.ts. */
  remoteAttachBuilt(ctx: PageContext, connection: GuestConnection, sessionId: unknown, make: (state: Snapshot) => Promise<BuiltAttachment>): Promise<{ snapshot: Snapshot; attachmentId: string | null }>;
  /** Preview browser for the sending contents or undefined outside a workspace window. */
  previewBrowserFor(contents: WebContents): PreviewBrowser | undefined;
  /** Main creates one in-memory tab copy table shared by window handlers and remote attach-tab and attach-check. Restart clears it. */
  copies: TabCopies;
  /** Local backendLink.call used only for browser-origins requests when allowing blocked navigation. */
  callBackend(request: unknown): Promise<unknown>;
  /** Capture the sender's registered context at request entry to select the window target's runner for navigation approval. */
  sourceOf(event: IpcMainInvokeEvent | IpcMainEvent): PageContext | null;
  /** Connection for hostId or null if absent. */
  connectionOf(hostId: string): GuestConnection | null;
}

/** main.ts builds the tab copy table once and shares dependencies between registerBrowserIpc and remote handlers. */
export function createBrowserIpcDeps(deps: Pick<BrowserIpcDeps, 'ipc' | 'previewBrowserFor' | 'callBackend' | 'attachBuilt' | 'remoteAttachBuilt' | 'sourceOf' | 'connectionOf'>): BrowserIpcDeps {
  return { ipc: deps.ipc, previewBrowserFor: deps.previewBrowserFor, callBackend: deps.callBackend, attachBuilt: deps.attachBuilt, remoteAttachBuilt: deps.remoteAttachBuilt,
    sourceOf: deps.sourceOf, connectionOf: deps.connectionOf, copies: createTabCopies({ redactUrl }) };
}

let browserIpcRegistered = false;
/** Quietly ignore late manual clicks on expired permissions or blocked navigations. AI app actions receive stale. */
const quietStale = <T>(work: Promise<T>): Promise<T | undefined> => work.catch((error: unknown) => {
  if ((error as { code?: unknown } | null)?.code === 'stale') return undefined;
  throw error;
});

export function registerBrowserIpc(deps: BrowserIpcDeps): void {
  if (browserIpcRegistered) return;
  browserIpcRegistered = true;
  // Even remote guest windows use this device's browser. Restrict access to the sending window's browser.
  const browser = (event: IpcMainInvokeEvent | IpcMainEvent): PreviewBrowser => { const current = deps.previewBrowserFor(event.sender); if (!current) throw new Error(t('desktop.browser.noWindow')); return current; };
  const text = (value: unknown): string => { if (typeof value !== 'string') throw new Error(t('desktop.browser.badRequest')); return value; };
  deps.ipc.handle('lair:browser-tabs', (event, projectKey: unknown, options?: unknown) => browser(event).tabs(text(projectKey), (options as { restore?: unknown } | null | undefined)?.restore === false ? { restore: false } : undefined));
  deps.ipc.handle('lair:browser-open', (event, projectKey: unknown, folder: unknown, url: unknown, focus?: unknown) => browser(event).open(text(projectKey), text(folder), text(url), focus === true).catch(error => { throw localizeBrowserInputError(error); }));
  deps.ipc.handle('lair:browser-navigate', (event, tabId: unknown, target: unknown) => {
    const value = (target ?? {}) as { url?: unknown; action?: unknown; focus?: unknown; offset?: unknown };
    // Accept only nonzero integer history offsets. nav-history rechecks limits and current bounds.
    // Treat history url as the expected redacted address from the list. Ignore non-string values.
    if (value.action === 'history') {
      // Reject invalid offsets before URL handling because the expected URL is only for comparison.
      if (typeof value.offset !== 'number' || !Number.isInteger(value.offset) || value.offset === 0 || Math.abs(value.offset) > NAV_HISTORY_LIMIT) throw new Error(t('desktop.browser.badRequest'));
      return browser(event).navigate(text(tabId), { action: 'history', offset: value.offset, ...(typeof value.url === 'string' ? { url: value.url } : {}) });
    }
    if (typeof value.url === 'string') return browser(event).navigate(text(tabId), { url: value.url, focus: value.focus === true }).catch(error => { throw localizeBrowserInputError(error); });
    if (value.action === 'back' || value.action === 'forward' || value.action === 'reload' || value.action === 'reload-hard' || value.action === 'stop') return browser(event).navigate(text(tabId), { action: value.action });
    throw new Error(t('desktop.browser.badRequest'));
  });
  // Fetch back and forward entries once per menu opening. lair:browser-history is reserved for visit history.
  deps.ipc.handle('lair:browser-nav-history', (event, tabId: unknown) => { const b = browser(event); return b.navHistory ? b.navHistory(text(tabId)) : unsupported(); });
  deps.ipc.handle('lair:browser-close', (event, tabId: unknown) => browser(event).close(text(tabId)));
  deps.ipc.handle('lair:browser-pin', (event, tabId: unknown, on: unknown) => browser(event).pin(text(tabId), on === true));
  deps.ipc.handle('lair:browser-mute', (event, tabId: unknown, on: unknown) => browser(event).mute(text(tabId), on === true));
  deps.ipc.handle('lair:browser-move', (event, tabId: unknown, toIndex: unknown) => {
    if (typeof toIndex !== 'number' || !Number.isFinite(toIndex)) throw new Error(t('desktop.browser.badRequest'));
    return browser(event).move(text(tabId), toIndex);
  });
  deps.ipc.handle('lair:browser-duplicate', (event, tabId: unknown) => browser(event).duplicate(text(tabId)).catch(error => { throw localizeBrowserInputError(error); }));
  deps.ipc.handle('lair:browser-reopen', (event, projectKey: unknown, folder: unknown) => browser(event).reopenClosed(text(projectKey), text(folder)).catch(error => { throw localizeBrowserInputError(error); }));
  // Older UIs omit optional gen. Ignore nonnumeric values.
  const surfaceGen = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  deps.ipc.on('lair:browser-show', (event, tabId: unknown, bounds: unknown, gen: unknown) => {
    const value = bounds as Partial<PreviewPlacement> | null | undefined;
    const numbers = value && [value.x, value.y, value.width, value.height].every(item => typeof item === 'number' && Number.isFinite(item));
    deps.previewBrowserFor(event.sender)?.show(typeof tabId === 'string' ? tabId : null, numbers ? value as PreviewPlacement : undefined, surfaceGen(gen));
  });
  // The UI reports focus changes across tabs, toolbar, address bar and page only on panel activation changes. State lasts for this window's browser lifetime.
  deps.ipc.on('lair:browser-panel-active', (event, active: unknown) => { deps.previewBrowserFor(event.sender)?.setPanelActive(active === true); });
  deps.ipc.handle('lair:browser-pick',(event, tabId: unknown, on: unknown) => browser(event).pick(text(tabId), on === true));
  deps.ipc.handle('lair:browser-area', (event, tabId: unknown, on: unknown) => browser(event).area(text(tabId), on === true));
  deps.ipc.handle('lair:browser-width', (event, tabId: unknown, width: unknown) => browser(event).setWidth(text(tabId), typeof width === 'number' ? width : null));
  deps.ipc.handle('lair:browser-cover', (event, tabId: unknown, gen: unknown) => browser(event).cover(text(tabId), surfaceGen(gen)));
  // Check trust first for every separate window operation.
  deps.ipc.handle('lair:browser-window-state', event => browser(event).surface.state());
  deps.ipc.handle('lair:browser-window-request', (event, restore: unknown) => browser(event).surface.request(restore === true));
  deps.ipc.handle('lair:browser-window-ready', event => browser(event).surface.ready());
  deps.ipc.handle('lair:browser-window-give-back', event => { browser(event).surface.giveBack(); });
  deps.ipc.handle('lair:browser-window-front', event => { browser(event).surface.front(); });
  deps.ipc.handle('lair:browser-window-to-primary', event => { browser(event).surface.toPrimary(); });
  deps.ipc.handle('lair:browser-console', (event, tabId: unknown) => browser(event).console(text(tabId)));
  deps.ipc.handle('lair:browser-answer-dialog', (event, tabId: unknown, accept: unknown, answer: unknown, seq: unknown) =>
    browser(event).answerDialog(text(tabId), accept === true, typeof answer === 'string' ? answer : undefined, typeof seq === 'number' ? seq : undefined));
  deps.ipc.handle('lair:browser-continue-certificate', (event, tabId: unknown) => browser(event).continueCertificate(text(tabId)));
  deps.ipc.handle('lair:browser-clear-data', (event, projectKey: unknown, expected: unknown) => browser(event).clearData(text(projectKey), expected));
  deps.ipc.handle('lair:browser-storage-mode', event => browser(event).storageMode());
  deps.ipc.handle('lair:browser-set-storage-mode', (event, mode: unknown) => browser(event).setStorageMode(mode));
  deps.ipc.handle('lair:browser-devtools', (event, tabId: unknown) => browser(event).devtools(text(tabId)));
  deps.ipc.handle('lair:browser-download-cancel', (event, tabId: unknown) => browser(event).downloadCancel(text(tabId)));
  deps.ipc.handle('lair:browser-download-show', (event, tabId: unknown) => browser(event).downloadShow(text(tabId)));
  deps.ipc.handle('lair:browser-share', (event, tabId: unknown, sessionId: unknown) =>
    browser(event).share(text(tabId), sessionId === null || sessionId === undefined ? null : text(sessionId)));
  deps.ipc.handle('lair:browser-takeover', (event, tabId: unknown, on: unknown) => browser(event).takeover(text(tabId), on === true));
  deps.ipc.handle('lair:browser-keep', (event, tabId: unknown, on: unknown) => browser(event).keep(text(tabId), on === true));
  deps.ipc.handle('lair:browser-dismiss-blocked', (event, tabId: unknown, id: unknown) => {
    if (typeof id !== 'number' || !Number.isInteger(id)) throw new Error(t('desktop.browser.badRequest'));
    return browser(event).dismissBlocked(text(tabId), id);
  });
  // For blocked navigation, accept only tab, block ID and scope. The browser derives folder, origin and attempt from live tab state and main calls the backend.
  deps.ipc.handle('lair:browser-allow-blocked', (event, tabId: unknown, id: unknown, scope: unknown) => {
    if (typeof id !== 'number' || !Number.isInteger(id)) throw new Error(t('desktop.browser.badRequest'));
    if (scope !== 'once' && scope !== 'project') throw new Error(t('desktop.browser.badRequest'));
    // Pin the owning window's runner at request entry. Save approval locally for local windows or on the host holding the remote conversation and folder.
    const ctx = deps.sourceOf(event);
    const hostId = ctx && ctx.targetId !== 'local' ? ctx.targetId : null;
    const send = hostId === null ? deps.callBackend : (request: unknown): Promise<unknown> => {
      const connection = deps.connectionOf(hostId);
      if (!connection) return Promise.reject(new Error(t('desktop.remote.notConnected')));
      return connection.call('lair:request', [request], { mutate: true });
    };
    return quietStale(browser(event).allowBlockedOrigin(text(tabId), id, scope, send));
  });
  deps.ipc.handle('lair:browser-thumb', (event, tabId: unknown) => browser(event).thumb(text(tabId)));
  // Attach tab copies through the same conversation checks and import-text flow as lair:attach-text in file-input.ts.
  // Before creating text, main rechecks project membership and excludes tabs owned by other conversations. The table resets on restart.
  const { copies } = deps;
  // Use UI 'ko' or 'en' only if conversation language is unavailable. Share attachTabCopy creation and table updates with remote attach-tab.
  // The tab stays in the local window's browser. The requesting page's target determines the local or remote destination conversation.
  deps.ipc.handle('lair:browser-attach-tab', async (event, sessionId: unknown, tabId: unknown, language: unknown) => {
    const b = browser(event);
    return attachTabCopy({ copies, copyView: b.copyView?.bind(b) }, text(tabId), language, make => deps.attachBuilt(event, sessionId, make));
  });
  deps.ipc.remote('lair:browser-attach-tab', async (ctx, connection, event, sessionId: unknown, tabId: unknown, language: unknown) => {
    const b = browser(event);
    return attachTabCopy({ copies, copyView: b.copyView?.bind(b) }, text(tabId), language, make => deps.remoteAttachBuilt(ctx, connection, sessionId, make));
  });
  const attachCheck = (event: IpcMainInvokeEvent | IpcMainEvent, sessionId: unknown, attachmentIds: unknown) => {
    const b = browser(event);
    const copyView = b.copyView?.bind(b);
    if (!copyView) throw new Error(tBrowser('desktopBrowser.copy.noBridge'));
    if (!Array.isArray(attachmentIds) || !attachmentIds.every((item): item is string => typeof item === 'string')) throw new Error(t('desktop.browser.badRequest'));
    return copies.check(copyView, text(sessionId), attachmentIds);
  };
  deps.ipc.handle('lair:browser-attach-check', (event, sessionId: unknown, attachmentIds: unknown) => attachCheck(event, sessionId, attachmentIds));
  deps.ipc.remote('lair:browser-attach-check', (_ctx, _connection, event, sessionId: unknown, attachmentIds: unknown) => attachCheck(event, sessionId, attachmentIds));
  deps.ipc.handle('lair:browser-open-external',(event, tabId: unknown) => browser(event).openExternal(text(tabId)));
  deps.ipc.handle('lair:browser-candidates', (event, projectKey: unknown, folder: unknown, ports: unknown) => {
    return browser(event).candidates(text(projectKey), text(folder), Array.isArray(ports) ? ports.filter((item): item is number => typeof item === 'number') : undefined);
  });
  // Manual controls are optional local browser methods. Reject requests for missing methods.
  const unsupported = (): never => { throw new Error(t('desktop.browser.badRequest')); };
  const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => { if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new Error(t('desktop.browser.badRequest')); return value as T; };
  deps.ipc.handle('lair:browser-zoom', (event, tabId: unknown, step: unknown) => {
    const b = browser(event);
    return b.zoom ? b.zoom(text(tabId), oneOf(step, ['in', 'out', 'reset'] as const)) : unsupported();
  });
  deps.ipc.handle('lair:browser-find', (event, tabId: unknown, query: unknown, options: unknown) => {
    const b = browser(event);
    const value = (options ?? {}) as { forward?: unknown; next?: unknown; gen?: unknown };
    return b.find ? b.find(text(tabId), text(query), { forward: value.forward !== false, next: value.next === true, gen: typeof value.gen === 'number' && Number.isFinite(value.gen) ? value.gen : 0 }) : unsupported();
  });
  deps.ipc.handle('lair:browser-find-stop', (event, tabId: unknown) => { const b = browser(event); return b.stopFind ? b.stopFind(text(tabId)) : unsupported(); });
  deps.ipc.handle('lair:browser-page-action', (event, tabId: unknown, token: unknown, action: unknown) => {
    const b = browser(event);
    return b.pageAction ? b.pageAction(text(tabId), text(token), oneOf(action, PREVIEW_PAGE_MENU_ITEMS)).catch(error => { throw localizeBrowserInputError(error); }) : unsupported();
  });
  deps.ipc.handle('lair:browser-print', (event, tabId: unknown) => { const b = browser(event); return b.print ? b.print(text(tabId)) : unsupported(); });
  deps.ipc.handle('lair:browser-pdf', (event, tabId: unknown) => { const b = browser(event); return b.savePdf ? b.savePdf(text(tabId)) : unsupported(); });
  deps.ipc.handle('lair:browser-permission-answer', (event, tabId: unknown, id: unknown, answer: unknown) => {
    const b = browser(event);
    return b.answerPermission ? quietStale(b.answerPermission(text(tabId), text(id), oneOf(answer, ['once', 'allow', 'block', 'dismiss'] as const))) : unsupported();
  });
  deps.ipc.handle('lair:browser-site-permissions', (event, projectKey: unknown) => { const b = browser(event); return b.sitePermissions ? b.sitePermissions(text(projectKey)) : unsupported(); });
  // Manual download actions accept only ID and action name. Resolve paths exclusively from the main process table.
  deps.ipc.handle('lair:browser-downloads', (event, projectKey: unknown, check: unknown) => { const b = browser(event); return b.downloads ? b.downloads(text(projectKey), check === true) : unsupported(); });
  deps.ipc.handle('lair:browser-download-control', (event, projectKey: unknown, id: unknown, action: unknown) => {
    const b = browser(event);
    return b.downloadControl ? b.downloadControl(text(projectKey), text(id), oneOf(action, PREVIEW_DOWNLOAD_ACTIONS)) : unsupported();
  });
  // Check history and bookmark argument shapes and allowed values here. Delegate processing to the browser.
  const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  deps.ipc.handle('lair:browser-history', (event, projectKey: unknown, query: unknown) => {
    const b = browser(event);
    const value = (query ?? {}) as { query?: unknown; who?: unknown; offset?: unknown; limit?: unknown; viewer?: unknown; id?: unknown };
    const request: PreviewHistoryQuery = {};
    if (typeof value.id === 'string') request.id = value.id;
    if (typeof value.query === 'string') request.query = value.query;
    if (value.who !== undefined) request.who = oneOf(value.who, PREVIEW_HISTORY_WHO);
    const offset = count(value.offset);
    if (offset !== undefined) request.offset = offset;
    const limit = count(value.limit);
    if (limit !== undefined) request.limit = limit;
    if (typeof value.viewer === 'string') request.viewer = value.viewer;
    return b.history ? b.history(text(projectKey), request) : unsupported();
  });
  deps.ipc.handle('lair:browser-history-delete', (event, projectKey: unknown, target: unknown) => {
    const b = browser(event);
    const value = (target ?? {}) as { ids?: unknown; range?: unknown; who?: unknown };
    let request: PreviewHistoryDeleteTarget;
    if (Array.isArray(value.ids)) {
      if (!value.ids.every((id): id is string => typeof id === 'string')) throw new Error(t('desktop.browser.badRequest'));
      request = { ids: value.ids };
    } else request = { range: oneOf(value.range, PREVIEW_HISTORY_RANGES), who: oneOf(value.who, PREVIEW_HISTORY_WHO) };
    return b.historyDelete ? b.historyDelete(text(projectKey), request) : unsupported();
  });
  deps.ipc.handle('lair:browser-history-suggest', (event, projectKey: unknown, input: unknown) => { const b = browser(event); return b.historySuggest ? b.historySuggest(text(projectKey), text(input)) : unsupported(); });
  deps.ipc.handle('lair:browser-bookmarks', (event, projectKey: unknown) => { const b = browser(event); return b.bookmarks ? b.bookmarks(text(projectKey)) : unsupported(); });
  deps.ipc.handle('lair:browser-bookmark-control', (event, projectKey: unknown, action: unknown) => {
    const b = browser(event);
    const value = (action ?? {}) as { action?: unknown; id?: unknown; url?: unknown; title?: unknown };
    const kind = oneOf(value.action, PREVIEW_BOOKMARK_ACTIONS);
    let request: PreviewBookmarkAction;
    if (kind === 'add') request = { action: 'add', url: text(value.url), title: text(value.title) };
    else if (kind === 'update') {
      request = { action: 'update', id: text(value.id) };
      if (value.title !== undefined) request.title = text(value.title);
      if (value.url !== undefined) request.url = text(value.url);
    } else request = { action: 'remove', id: text(value.id) };
    return b.bookmarkControl ? b.bookmarkControl(text(projectKey), request) : unsupported();
  });
  // Login vault actions are manual only. The browser sets actor and guest window browsers throw.
  deps.ipc.handle('lair:browser-vault-list', (event, projectKey: unknown) => { const b = browser(event); return b.vaultList ? b.vaultList(text(projectKey)) : unsupported(); });
  deps.ipc.handle('lair:browser-vault-delete', (event, projectKey: unknown, ids: unknown) => { const b = browser(event); return b.vaultDelete ? b.vaultDelete(text(projectKey), strings(ids)) : unsupported(); });
  deps.ipc.handle('lair:browser-vault-forget', (event, projectKey: unknown, origins: unknown) => { const b = browser(event); return b.vaultForget ? b.vaultForget(text(projectKey), strings(origins)) : unsupported(); });
  deps.ipc.handle('lair:browser-vault-fill', (event, tabId: unknown, id: unknown, part?: unknown) => {
    const b = browser(event);
    return b.vaultFill ? b.vaultFill(text(tabId), text(id), part === undefined ? 'login' : oneOf(part, ['login', 'code'] as const)) : unsupported();
  });
  // Check only shapes and limits for two-factor codes and profiles. Defer decisions to vault and browser. Never log values, codes or keys.
  const bounded = (value: unknown, limit: number): string => { const each = text(value); if (each.length > limit) throw new Error(t('desktop.browser.badRequest')); return each; };
  deps.ipc.handle('lair:browser-vault-code', (event, projectKey: unknown, input: unknown) => {
    const b = browser(event);
    const request = codeInput(input);
    return b.vaultCode ? b.vaultCode(bounded(projectKey, 4096), request) : unsupported();
  });
  deps.ipc.handle('lair:browser-vault-code-cancel', event => { const b = browser(event); return b.vaultCodeCancel ? b.vaultCodeCancel() : unsupported(); });
  deps.ipc.handle('lair:browser-vault-code-remove', (event, projectKey: unknown, id: unknown) => { const b = browser(event); return b.vaultCodeRemove ? b.vaultCodeRemove(text(projectKey), bounded(id, 200)) : unsupported(); });
  deps.ipc.handle('lair:browser-vault-code-copy', (event, projectKey: unknown, id: unknown) => { const b = browser(event); return b.vaultCodeCopy ? b.vaultCodeCopy(text(projectKey), bounded(id, 200)) : unsupported(); });
  // Check only shapes and limits for browser imports. Defer decisions to job.ts. Never log passwords, tokens or paths.
  deps.ipc.handle('lair:browser-import-sources', (event, projectKey: unknown) => { const b = browser(event); return b.importSources ? b.importSources(bounded(projectKey, 4096)) : unsupported(); });
  deps.ipc.handle('lair:browser-import-pick', (event, projectKey: unknown) => { const b = browser(event); return b.importPick ? b.importPick(bounded(projectKey, 4096)) : unsupported(); });
  deps.ipc.handle('lair:browser-import-start', (event, projectKey: unknown, input: unknown) => {
    const b = browser(event);
    const request = importInput(input);
    return b.importStart ? b.importStart(bounded(projectKey, 4096), request, event.sender) : unsupported();
  });
  deps.ipc.handle('lair:browser-import-cancel', event => { const b = browser(event); return b.importCancel ? b.importCancel() : unsupported(); });
  deps.ipc.handle('lair:browser-import-delete-file', (event, token: unknown) => { const b = browser(event); return b.importDeleteFile ? b.importDeleteFile(bounded(token, 200)) : unsupported(); });
  deps.ipc.handle('lair:browser-profile-get', (event, projectKey: unknown, id: unknown) => { const b = browser(event); return b.profileGet ? b.profileGet(text(projectKey), bounded(id, 200)) : unsupported(); });
  deps.ipc.handle('lair:browser-profile-save', (event, projectKey: unknown, input: unknown) => {
    const b = browser(event);
    const request = profileInput(input);
    return b.profileSave ? b.profileSave(text(projectKey), request) : unsupported();
  });
  deps.ipc.handle('lair:browser-profile-remove', (event, projectKey: unknown, ids: unknown) => { const b = browser(event); return b.profileRemove ? b.profileRemove(text(projectKey), strings(ids)) : unsupported(); });
  deps.ipc.handle('lair:browser-profile-fill-preview', (event, tabId: unknown, profileId: unknown) => { const b = browser(event); return b.profileFillPreview ? b.profileFillPreview(text(tabId), bounded(profileId, 200)) : unsupported(); });
  deps.ipc.handle('lair:browser-profile-fill', (event, tabId: unknown, planId: unknown, section: unknown, on: unknown) => {
    const b = browser(event);
    const input = profileFillInput(section, on);
    return b.profileFill ? b.profileFill(text(tabId), bounded(planId, 200), input.section, input.on) : unsupported();
  });
  deps.ipc.handle('lair:browser-login-answer', (event, tabId: unknown, offerId: unknown, answer: unknown) => {
    const b = browser(event);
    return b.loginAnswer ? b.loginAnswer(text(tabId), text(offerId), oneOf(answer, ['save', 'skip', 'never'] as const)) : unsupported();
  });
  deps.ipc.handle('lair:browser-login-states', event => { const b = browser(event); return b.loginStates ? b.loginStates() : unsupported(); });
  deps.ipc.handle('lair:browser-site-permission-remove', (event, projectKey: unknown, origin: unknown, kind: unknown) => {
    const b = browser(event);
    return b.removeSitePermission ? b.removeSitePermission(text(projectKey), text(origin), oneOf(kind, PREVIEW_SITE_PERMISSION_KINDS)) : unsupported();
  });
}
