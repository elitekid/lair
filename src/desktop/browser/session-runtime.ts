import { app, session, type Session, type WebContents } from 'electron';
import { parseAcceptCh } from './client-hints';
import { browserNative } from './library-native';
import { matchRequestUserAgent, nameInUserAgent, setLoginUserAgent } from './login-user-agent';
import { taskContents } from './task-contents';

// Preview browser windows can share a session partition.
// Install permission, file request and download handlers once per partition. Route requests only to the window owning the contents.
// Windows register references via acquire/release. Remove handlers when the last owner releases.

type PermissionRequestHandler = NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>;
type PermissionCheckHandler = NonNullable<Parameters<Session['setPermissionCheckHandler']>[0]>;
type FileRequestHandler = (details: Electron.OnBeforeRequestListenerDetails, callback: (response: Electron.CallbackResponse) => void) => void;

/** Window handlers. owns identifies the window responsible for the contents. Only that window receives the remaining calls. */
export interface SessionOwner {
  /** Does this window own the tab view? One table lookup. */
  owns(contents: WebContents): boolean;
  request: PermissionRequestHandler;
  check: PermissionCheckHandler;
  file: FileRequestHandler;
  download(item: Electron.DownloadItem, contents: WebContents): void;
}

export interface SessionRuntime {
  /** Register an owner and install handlers once per partition. Run prepare (e.g. guest proxy setup) before first installation. Reentrant calls await the same Promise. */
  acquire(partition: string, owner: SessionOwner, prepare?: (ses: Session) => Promise<void>): Promise<void>;
  /** Release an owner and uninstall handlers when the last owner leaves. */
  release(partition: string, owner: SessionOwner): void;
  /** Clear partition storage, cache and origins' remembered Accept-CH requests. */
  clearData(partition: string): Promise<void>;
}

interface Entry {
  owners: Set<SessionOwner>;
  ready: Promise<void>;
  onDownload: ((event: Electron.Event, item: Electron.DownloadItem, contents?: WebContents) => void) | null;
  /** In-memory map of top-level origins to high-entropy hints requested via Accept-CH in top-level responses. */
  acceptCh: Map<string, Set<string>>;
}

interface Hint { name: string; value: string }
interface Brand { brand: string; version: string }
interface ProfileEntries {
  spProfile(ua: string, preferred: string[], version: string, platform: string, arch: string, system: string): {
    plain: string; languages: string; low: Hint[]; high: Hint[];
    brands: Brand[]; fullVersionList: Brand[]; fullVersion: string;
    platform: string; platformVersion: string; architecture: string; bitness: string;
    model: string; mobile: boolean; wow64: boolean; formFactors: string[];
  };
}

/** Limit remembered Accept-CH origins, evicting the oldest first. */
const ACCEPT_CH_ORIGIN_LIMIT = 256;

function originOf(url: string | undefined): string {
  if (!url) return '';
  try { return new URL(url).origin; } catch { return ''; }
}

/** Top-level document origin of the requesting frame, or empty if the frame is gone. */
function topOriginOf(details: Electron.OnBeforeSendHeadersListenerDetails): string {
  if (details.resourceType === 'mainFrame') return originOf(details.url);
  try { return originOf(details.frame?.top?.url); } catch { return ''; }
}

function hasHeader(headers: Record<string, string>, lowerName: string): boolean {
  for (const key in headers) {
    if (key.toLowerCase() === lowerName) return true;
  }
  return false;
}

/** As in Chrome, a new Accept-CH replaces the origin's entire list. An empty list revokes it. */
function rememberAcceptCh(entry: Entry, origin: string, names: readonly string[]): void {
  if (!origin) return;
  // Reinsert as the most recent entry.
  entry.acceptCh.delete(origin);
  if (names.length === 0) return;
  entry.acceptCh.set(origin, new Set(names));
  while (entry.acceptCh.size > ACCEPT_CH_ORIGIN_LIMIT) {
    const oldest = entry.acceptCh.keys().next();
    if (oldest.done) break;
    entry.acceptCh.delete(oldest.value);
  }
}

export function createSessionRuntime(): SessionRuntime {
  const entries = new Map<string, Entry>();
  /** Cache owners by requesting contents. Recheck owns every time to avoid routing stale entries to the wrong window. */
  const cache = new WeakMap<WebContents, SessionOwner>();

  function ownerOf(entry: Entry, contents: WebContents | null | undefined): SessionOwner | undefined {
    if (!contents) return undefined;
    const cached = cache.get(contents);
    if (cached && entry.owners.has(cached) && cached.owns(contents)) return cached;
    for (const owner of entry.owners) {
      if (!owner.owns(contents)) continue;
      cache.set(contents, owner);
      return owner;
    }
    return undefined;
  }

  async function install(partition: string, entry: Entry, prepare?: (ses: Session) => Promise<void>): Promise<void> {
    const ses = session.fromPartition(partition);
    if (prepare) await prepare(ses);
    let languages: string[];
    try { languages = app.getPreferredSystemLanguages(); } catch { languages = [app.getLocale()]; }
    let systemVersion = '';
    try { systemVersion = process.getSystemVersion(); } catch { systemVersion = ''; }
    // Strip Electron and app markers before reducing the Chrome version and deriving matching hints.
    const ua = ses.getUserAgent().replace(/ Electron\/\S+/, '').replace(/(\(KHTML, like Gecko\)) .*?(?= Chrome\/)/, '$1');
    const { plain, languages: accept, low, high, ...metadata } = browserNative<ProfileEntries>().spProfile(
      ua, languages, process.versions.chrome, process.platform, process.arch, systemVersion);
    ses.setUserAgent(plain, accept);
    // Cross-origin iframes use the app default for navigator.userAgent.
    app.userAgentFallback = plain;
    const highHints = new Map(high.map(({ name, value }) => [name, value] as const));
    const login = { plain, named: nameInUserAgent(plain, app.getVersion()), metadata };
    setLoginUserAgent(ses, login);
    ses.webRequest.onBeforeSendHeaders({ urls: ['https://*/*', 'wss://*/*', 'http://*/*', 'ws://*/*'] }, (details, callback) => {
      const headers = details.requestHeaders;
      let changed = matchRequestUserAgent(details, login);
      // Client hints go to secure addresses only. Plain ones pass here for the User-Agent, e.g. leaving a sign-in page.
      if (details.url.startsWith('http:') || details.url.startsWith('ws:')) { callback(changed ? { requestHeaders: headers } : {}); return; }
      for (const { name, value } of low) {
        if (hasHeader(headers, name)) continue;
        headers[name] = value;
        changed = true;
      }
      if (entry.acceptCh.size > 0) {
        // Send high-entropy hints only on same-origin requests under the requesting top-level origin. Exclude third-party resources.
        const origin = originOf(details.url);
        const requested = entry.acceptCh.get(origin);
        if (requested && topOriginOf(details) === origin) {
          for (const name of requested) {
            const value = highHints.get(name);
            if (value === undefined || hasHeader(headers, name)) continue;
            headers[name] = value;
            changed = true;
          }
        }
      }
      callback(changed ? { requestHeaders: headers } : {});
    });
    ses.webRequest.onHeadersReceived({ urls: ['https://*/*'] }, (details, callback) => {
      // Chrome honors Accept-CH only on top-level responses, ignoring subresources and iframes.
      const responseHeaders = details.resourceType === 'mainFrame' ? details.responseHeaders : undefined;
      if (responseHeaders) {
        let names: string[] | null = null;
        for (const key in responseHeaders) {
          if (key.toLowerCase() !== 'accept-ch') continue;
          names ??= [];
          for (const value of responseHeaders[key]) names.push(...parseAcceptCh(value));
        }
        if (names) rememberAcceptCh(entry, originOf(details.url), names);
      }
      callback({});
    });
    // Deny permissions, files and downloads when no owner is found.
    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      const owner = ownerOf(entry, contents);
      if (owner) owner.request(contents, permission, callback, details); else callback(false);
    });
    ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
      const owner = ownerOf(entry, contents);
      return owner ? owner.check(contents, permission, requestingOrigin, details) : false;
    });
    ses.setDevicePermissionHandler(() => false);
    ses.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (details, callback) => {
      const owner = ownerOf(entry, details.webContents && !details.webContents.isDestroyed() ? details.webContents : null);
      if (owner) owner.file(details, callback); else callback({ cancel: true });
    });
    // Register one named listener so teardown removes only this listener.
    entry.onDownload = function onWillDownload(_event, item, contents) {
      const owner = ownerOf(entry, contents);
      if (owner && contents) owner.download(item, contents);
      // The task lease watcher saves task tab downloads. Let them proceed.
      else if (!contents || !taskContents.has(contents)) item.cancel();
    };
    ses.on('will-download', entry.onDownload);
  }

  function uninstall(partition: string, entry: Entry): void {
    const ses = session.fromPartition(partition);
    if (entry.onDownload) ses.removeListener('will-download', entry.onDownload);
    entry.onDownload = null;
    ses.webRequest.onBeforeRequest(null);
    ses.webRequest.onBeforeSendHeaders(null);
    ses.webRequest.onHeadersReceived(null);
    entry.acceptCh.clear();
    // Empty handlers default to allow, so install denial handlers on teardown.
    ses.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false); });
    ses.setPermissionCheckHandler(() => false);
  }

  return {
    acquire(partition, owner, prepare) {
      let entry = entries.get(partition);
      if (!entry) {
        const created: Entry = { owners: new Set(), ready: Promise.resolve(), onDownload: null, acceptCh: new Map() };
        created.ready = install(partition, created, prepare).catch(error => {
          // Remove failed entries so the next acquire retries setup from scratch.
          if (entries.get(partition) === created) entries.delete(partition);
          throw error;
        });
        entries.set(partition, created);
        entry = created;
      }
      entry.owners.add(owner);
      const waiting = entry;
      return waiting.ready.catch(error => { waiting.owners.delete(owner); throw error; });
    },
    release(partition, owner) {
      const entry = entries.get(partition);
      if (!entry) return;
      entry.owners.delete(owner);
      if (entry.owners.size > 0) return;
      // Wait for installation before teardown. Skip teardown if an owner reacquired meanwhile.
      void entry.ready.then(() => {
        if (entry.owners.size > 0 || entries.get(partition) !== entry) return;
        entries.delete(partition);
        uninstall(partition, entry);
      }, () => undefined);
    },
    async clearData(partition) {
      entries.get(partition)?.acceptCh.clear();
      const ses = session.fromPartition(partition);
      await ses.clearStorageData();
      await ses.clearCache();
    },
  };
}
