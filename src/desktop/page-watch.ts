import type { WebContents } from 'electron';
import type { IpcEventChannel } from '../shared/ipc-channels';
import { PAGE_SUBSCRIBER } from '../shared/page-subscriber';
import type { IpcRegister } from './ipc-register';
import type { Send } from './targets/send';
import type { PageContext, WindowRegistry } from './targets/window-registry';

/** Scope workspace and single-file watches to backend subscriber 'window:<page ID>' and notify only that page. */
interface PageWatchDeps {
  handle: IpcRegister['handle'];
  callBackend(request: unknown): Promise<unknown>;
  quitting(): boolean;
  fromSender: WindowRegistry['fromSender'];
  /** Live registry entry for this page or null. */
  entry: WindowRegistry['entry'];
  /** Send legacy 'window' events to the last focused 'local' page. */
  lastFocused: WindowRegistry['lastFocused'];
  toOwner: Send['toOwner'];
}

interface Tracked {
  ctx: PageContext;
  contents: WebContents;
  workspace: boolean;
  file: boolean;
  /** Unsubscribe when the page closes or navigates away. */
  gone: (...args: unknown[]) => void;
}

export function registerPageWatch(deps: PageWatchDeps) {
  const tracked = new Map<number, Tracked>();

  function release(pageId: number): void {
    const page = tracked.get(pageId);
    if (!page) return;
    tracked.delete(pageId);
    if (!page.contents.isDestroyed()) { page.contents.removeListener('destroyed', page.gone); page.contents.removeListener('did-start-navigation', page.gone); }
    const subscriber = `window:${pageId}`;
    if (page.workspace) void deps.callBackend({ kind: 'watch-workspace', scope: null, subscriber }).catch(() => undefined);
    if (page.file) void deps.callBackend({ kind: 'watch-file', target: null, subscriber }).catch(() => undefined);
  }

  /** Unsubscribe closed or replaced pages. Also prune unregistered pages on subscription and notification. */
  function sweep(): void {
    for (const [pageId, page] of tracked) if (!deps.entry(page.ctx)) release(pageId);
  }

  async function watch(kind: 'workspace' | 'file', event: Parameters<WindowRegistry['fromSender']>[0], value: unknown): Promise<unknown> {
    if (deps.quitting()) return false;
    const ctx = deps.fromSender(event);
    const page = ctx ? deps.entry(ctx) : null;
    if (!ctx || !page) return false;
    sweep();
    let item = tracked.get(ctx.pageId);
    if (!item) {
      const contents = page.contents;
      const gone = (details?: unknown): void => {
        // Handle did-start-navigation only for main-frame changes to another document.
        const navigation = details as { isMainFrame?: boolean; isSameDocument?: boolean } | undefined;
        if (navigation && (navigation.isMainFrame !== true || navigation.isSameDocument === true)) return;
        release(ctx.pageId);
      };
      item = { ctx, contents, workspace: false, file: false, gone };
      contents.once('destroyed', gone);
      contents.on('did-start-navigation', gone);
      tracked.set(ctx.pageId, item);
    }
    const subscriber = `window:${ctx.pageId}`;
    if (kind === 'workspace') item.workspace = value != null; else item.file = value != null;
    const request = kind === 'workspace' ? { kind: 'watch-workspace', scope: value, subscriber } : { kind: 'watch-file', target: value, subscriber };
    try { return await deps.callBackend(request); }
    finally { if (!item.workspace && !item.file) release(ctx.pageId); }
  }

  deps.handle('lair:watch-workspace', (event, scope: unknown) => watch('workspace', event, scope));
  deps.handle('lair:watch-file', (event, target: unknown) => watch('file', event, target));

  return {
    /** Notify only the subscribing page. Drop events and unsubscribe if gone. Return false for remote UUIDs so the caller handles them. */
    deliver(subscriber: unknown, channel: IpcEventChannel, args: unknown[]): boolean {
      // Route legacy 'window' or missing subscribers to the last focused local page.
      if (!subscriber || subscriber === 'window') {
        const front = deps.lastFocused('local');
        if (front) deps.toOwner(front.ctx, channel, ...args);
        return true;
      }
      const match = typeof subscriber === 'string' ? PAGE_SUBSCRIBER.exec(subscriber) : null;
      if (!match) return false;
      const pageId = Number(match[1]);
      const page = tracked.get(pageId);
      if (!page || !deps.toOwner(page.ctx, channel, ...args)) release(pageId);
      return true;
    },
  };
}
