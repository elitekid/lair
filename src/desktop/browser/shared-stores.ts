import { shell } from 'electron';
import { join } from 'node:path';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { PreviewSitePermissionKind } from '../../shared/preview-tab';
import { createVault } from './app-vault';
import { createLibraryStores, withLibraryRemote, type LibraryRemoteOptions } from './library-stores';
import type { PermissionBroker } from './site-permissions';
import { createTabFile, type TabFile } from './tab-store';
import type { Vault } from './vault';
import { createWindowFile, type WindowFile } from './window-file';

// Stores shared by preview browser windows.
// Each data directory has one writer for downloads, history, bookmarks, vault, persisted tabs and separate windows, plus one code-copy generation.
// Windows subscribe via join and unsubscribe via leave. Flush and dispose only when the last window leaves.
// These stores were previously created per window in createPreviewBrowser.

/** Window subscription interface. */
export interface SharedSubscriber {
  /**
   * Subscriber target ('local' by default or a connected host ID). Only local subscribers receive changes to this machine's library.
   * Remote windows receive only their host's events via guest-events.ts. Switching targets recreates the browser and replaces its subscription.
   */
  targetId?: string;
  /** Send to this window's renderer. */
  send(channel: IpcEventChannel, payload: unknown): void;
  /** Forward library changes to remote devices once across local windows. Guest windows have no forwarder. */
  libraryEvent?: LibraryRemoteOptions['libraryEvent'];
  /** Refresh vault state for this window's tabs in the partition. */
  refreshLogins(partition: string): void;
  /** Window permission manager for propagating data and permission removal. */
  permissions: Pick<PermissionBroker, 'invalidate' | 'remove'>;
}

/** One code-copy generation and clear timer prevent a stale timer in window A from erasing text copied in B. */
export interface CodeCopyGuard {
  /** Begin a copy by canceling the previous clear and returning the incremented generation. */
  begin(): number;
  current(generation: number): boolean;
  /** Schedule clearing after ms. begin canceled the previous timer. */
  later(run: () => void, ms: number): void;
}

export interface SharedStores extends ReturnType<typeof createLibraryStores> {
  vault: Vault;
  tabFile: TabFile;
  windowFile: WindowFile;
  copy: CodeCopyGuard;
  /** Notify tabs in all windows sharing the partition of vault changes. */
  vaultChanged(partition: string): void;
  /** Invalidate all permission managers sharing the partition when clearing site data. */
  invalidatePermissions(partition: string): void;
  /** The caller deletes the site permission from disk (throwing on failure). Clear one-time grants in other windows too. */
  removePermission(partition: string, origin: string, kind: PreviewSitePermissionKind): boolean;
  /** Unsubscribe. Flush and dispose on last departure. */
  leave(): void;
}

export interface SharedStoresHub {
  /** Use progressMs only when creating the stores. */
  join(subscriber: SharedSubscriber, progressMs: number): SharedStores;
  /** Return the vault for Chrome extension tab autofill while a browser window keeps the stores alive, otherwise null. */
  vault(): Vault | null;
}

interface Core extends ReturnType<typeof createLibraryStores> {
  vault: Vault;
  tabFile: TabFile;
  windowFile: WindowFile;
  copy: CodeCopyGuard;
  subscribers: Set<SharedSubscriber>;
  dispose(): void;
}

export function createSharedStores(options: { dataDirectory: string; log: (line: string) => void }): SharedStoresHub {
  const { dataDirectory, log } = options;
  let core: Core | null = null;

  function create(progressMs: number): Core {
    const subscribers = new Set<SharedSubscriber>();
    /** Notify local subscribers only. Forward once through the first remote channel, excluding windows connected to another host. */
    const fanOut = (channel: IpcEventChannel, payload: unknown): void => {
      let remote: LibraryRemoteOptions['libraryEvent'];
      for (const subscriber of subscribers) {
        if ((subscriber.targetId ?? 'local') !== 'local') continue;
        subscriber.send(channel, payload);
        remote ??= subscriber.libraryEvent;
      }
      withLibraryRemote(() => undefined, remote)(channel, payload);
    };
    const stores = createLibraryStores({ dataDirectory, log, send: fanOut, showItem: path => shell.showItemInFolder(path), progressMs });
    const vault = createVault({ dataDirectory, platform: process.platform, log, loaded: partition => { for (const subscriber of subscribers) subscriber.refreshLogins(partition); } });
    const tabFile = createTabFile({ filePath: join(dataDirectory, 'preview-browser.json'), log });
    const windowFile = createWindowFile(join(dataDirectory, 'browser-window.json'));
    let copyGeneration = 0;
    let copyTimer: NodeJS.Timeout | null = null;
    const copy: CodeCopyGuard = {
      begin() {
        if (copyTimer) { clearTimeout(copyTimer); copyTimer = null; }
        return ++copyGeneration;
      },
      current: generation => generation === copyGeneration,
      later(run, ms) {
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copyTimer = null; run(); }, ms);
      },
    };
    return {
      ...stores, vault, tabFile, windowFile, copy, subscribers,
      dispose() {
        tabFile.dispose();
        stores.downloadList.dispose();
        stores.historyStore.dispose();
        stores.bookmarkStore.dispose();
        if (copyTimer) { clearTimeout(copyTimer); copyTimer = null; }
      },
    };
  }

  return {
    vault: () => core?.vault ?? null,
    join(subscriber, progressMs) {
      const joined = core ?? create(progressMs);
      core = joined;
      joined.subscribers.add(subscriber);
      let left = false;
      return {
        downloadList: joined.downloadList,
        historyStore: joined.historyStore,
        bookmarkStore: joined.bookmarkStore,
        send: joined.send,
        vault: joined.vault,
        tabFile: joined.tabFile,
        windowFile: joined.windowFile,
        copy: joined.copy,
        vaultChanged(partition) { for (const each of joined.subscribers) each.refreshLogins(partition); },
        invalidatePermissions(partition) { for (const each of joined.subscribers) each.permissions.invalidate(partition); },
        removePermission(partition, origin, kind) {
          const removed = subscriber.permissions.remove(partition, origin, kind);
          for (const each of joined.subscribers) {
            if (each === subscriber) continue;
            // The caller already removed the file. Ignore failures to revoke one-time grants in other windows.
            try { each.permissions.remove(partition, origin, kind); } catch { /* Ignore. */ }
          }
          return removed;
        },
        leave() {
          if (left) return;
          left = true;
          joined.subscribers.delete(subscriber);
          if (joined.subscribers.size > 0 || core !== joined) return;
          core = null;
          joined.dispose();
        },
      };
    },
  };
}
