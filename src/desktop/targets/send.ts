import type { IpcEventChannel } from '../../shared/ipc-channels';
import { raiseWindow } from '../raise-window';
import type { PageContext, WindowRegistry } from './window-registry';

/**
 * Three named routes for sending to renderer pages.
 * Auxiliary windows such as capture overlays, recording bars, dialogs and screen host capture windows are outside the registry and unreachable here.
 */
export function createSend(registry: Pick<WindowRegistry, 'isLive' | 'entry' | 'pages'>) {
  /** Send only if the requesting page ID is still current. Return true on delivery. */
  function toOwner(ctx: PageContext, channel: IpcEventChannel, ...args: unknown[]): boolean {
    const entry = registry.entry(ctx);
    if (!entry) return false;
    entry.contents.send(channel, ...args);
    return true;
  }

  /** Raise the page's window after it receives a capture or recording card. Skip if the page is gone. */
  function raise(ctx: PageContext | null): void {
    const entry = ctx ? registry.entry(ctx) : null;
    if (entry) raiseWindow(entry.window);
  }

  /** Send to all live pages bound to the target except the excluded page. Return the delivery count. */
  function toTarget(targetId: string, channel: IpcEventChannel, args: unknown[], options?: { except?: PageContext }): number {
    let sent = 0;
    for (const page of registry.pages(targetId)) {
      if (options?.except && page.ctx.contentsId === options.except.contentsId && page.ctx.pageId === options.except.pageId) continue;
      page.contents.send(channel, ...args);
      sent += 1;
    }
    return sent;
  }

  /** Send to all workspace pages only for shared settings and app lifecycle state. */
  function toAll(channel: IpcEventChannel, ...args: unknown[]): void {
    for (const page of registry.pages()) page.contents.send(channel, ...args);
  }

  return { toOwner, raise, toTarget, toAll };
}

export type Send = ReturnType<typeof createSend>;
