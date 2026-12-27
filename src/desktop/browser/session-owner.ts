import type { WebContents } from 'electron';
import { t } from '../../shared/i18n/desktop-browser';
import type { PreviewSitePermissionKind } from '../../shared/preview-tab';
import { fileRequestAllowed } from './local-file';
import type { SessionOwner } from './session-runtime';
import { redactAgentText } from './net-redact';
import { redactSecretText } from './secret-guard';
import { kindOfCheck, kindsOfRequest, type PermissionBroker } from './site-permissions';
import { notificationsOwnedElsewhere } from '../windows-app-id';

// Handlers registered by one preview browser window with session-runtime.ts.
// The runtime installs session handlers. This window evaluates requests for its own tabs only.

/** Tab fields used here. Pass Tab from preview-browser.ts directly. */
export interface OwnerTab {
  closed: boolean;
  doc: number;
  partition: string;
  view: { webContents: WebContents };
  info: { id: string; folder: string; ownerSessionId?: string; sharedSessionId?: string };
  run: { downloads: string[] } | null;
}
/** Fields that determine whether a live attempt may download. */
export interface OwnerLive { agentDownloads: boolean }

export interface SessionOwnerDeps<T extends OwnerTab, L extends OwnerLive> {
  tabByContents: Pick<WeakMap<WebContents, T>, 'get' | 'has'>;
  guest: boolean;
  /** Shared permission gate. Return null unless tab, kind and origin match. */
  gate(contents: WebContents | null, requesting: string, kinds: PreviewSitePermissionKind[] | null): { tab: T; origin: string; kinds: PreviewSitePermissionKind[]; agent: boolean } | null;
  permissions: Pick<PermissionBroker, 'request' | 'allowed'>;
  notice(tab: T, text: string): void;
  humanDownloads(tab: T): boolean;
  startDownload(tab: T, item: Electron.DownloadItem, name: string): void;
  liveAttemptOf(sessionId: string): L | null;
  startAgentDownload(tab: T, item: Electron.DownloadItem, name: string, live: L): void;
}

export function createSessionOwner<T extends OwnerTab, L extends OwnerLive>(deps: SessionOwnerDeps<T, L>): SessionOwner {
  const { tabByContents, guest, gate, permissions, notice } = deps;
  return {
    owns: contents => tabByContents.has(contents),
    // Both device permission handlers check the gate before persistent or one-time grants. Allow clipboard writes silently and deny other unhandled requests.
    request(contents, permission, callback, details) {
      const requester = contents ? tabByContents.get(contents) : undefined;
      if (permission === 'clipboard-sanitized-write') { callback(Boolean(requester)); return; }
      // Allow fullscreen video in our tabs without prompting, like Chrome. disableHtmlFullscreenWindowResize keeps it inside the panel.
      if (permission === 'fullscreen') { callback(Boolean(requester)); return; }
      // A web notification creates the same Windows presenter as the app's own.
      if (permission === 'notifications' && notificationsOwnedElsewhere()) { callback(false); return; }
      const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined;
      const found = gate(contents, details.requestingUrl ?? '', kindsOfRequest(permission, mediaTypes));
      if (!found) { callback(false); return; }
      permissions.request({ tabId: found.tab.info.id, doc: found.tab.doc, partition: found.tab.partition, origin: found.origin, kinds: found.kinds }, callback);
    },
    check(contents, permission, requestingOrigin, details) {
      const requester = contents ? tabByContents.get(contents) : undefined;
      if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') return Boolean(requester);
      if (permission === 'notifications' && notificationsOwnedElsewhere()) return false;
      const kind = kindOfCheck(permission, details.mediaType);
      const found = gate(contents, requestingOrigin, kind ? [kind] : null);
      return found !== null && permissions.allowed({ tabId: found.tab.info.id, doc: found.tab.doc, partition: found.tab.partition, origin: found.origin, kinds: found.kinds });
    },
    // Restrict file requests (documents, frames, images and scripts) to the tab workspace. Reject missing, closed or obsolete views by webContents. A reviving tab loads its new view while still suspended.
    file(details, callback) {
      const contents = details.webContents;
      const tab = contents && !contents.isDestroyed() ? tabByContents.get(contents) : undefined;
      const live = tab && !tab.closed && tab.view.webContents === contents;
      callback(tab && live && fileRequestAllowed(details.url, tab.info.folder, guest) ? {} : { cancel: true });
    },
    download(item, contents) {
      const found = tabByContents.get(contents);
      const tab = found && found.view.webContents === contents ? found : undefined;
      const name = item.getFilename();
      if (!tab) { item.cancel(); return; }
      // Attribute downloads at start. Human turns and shared user tabs with human input since the last action or no live attempt count as human downloads.
      if (deps.humanDownloads(tab)) { deps.startDownload(tab, item, name); return; }
      const owner = tab.info.ownerSessionId;
      const live = deps.liveAttemptOf((owner ?? tab.info.sharedSessionId)!);
      const why = !live ? t('desktopBrowser.download.requestEnded')
        : !live.agentDownloads ? t('desktopBrowser.download.notAllowed') : '';
      if (why || !live) {
        item.cancel();
        notice(tab, `${why} · ${name}`);
        tab.run?.downloads.push(redactAgentText(redactSecretText(tab, name)).slice(0, 100).replace(/[\uD800-\uDBFF]$/, '')); // Redact the original name before truncating to 100 characters.
        return;
      }
      deps.startAgentDownload(tab, item, name, live);
    },
  };
}
