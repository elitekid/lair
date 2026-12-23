import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';

/** Immutable workspace page context assigned at registration. */
export interface PageContext {
  /** Increment on each registration to distinguish contexts even when registering the same contents again. */
  readonly pageId: number;
  readonly contentsId: number;
  /** 'local' or the connected host in guest mode. */
  readonly targetId: string;
}

export interface PageEntry {
  readonly ctx: PageContext;
  readonly window: BrowserWindow;
  readonly contents: WebContents;
}

export interface WindowRegistryDeps {
  /** Exact renderer URL for trusted checks. */
  pageUrl: string;
}

/**
 * Register workspace pages only. Exclude auxiliary windows such as capture overlays, recording bars, dialogs and host capture windows.
 * Use one Map for ordering and lookup. Call remove before window closure.
 */
export function createWindowRegistry(deps: WindowRegistryDeps) {
  const entries = new Map<number, PageEntry>();
  /** Last focus sequence or registration sequence if never focused. Higher means more recent. */
  const order = new Map<number, number>();
  /** Windows only. Track the owner contentsId when a child window last had focus. Clear on workspace focus without changing order. */
  let auxFront: number | null = null;
  const unwatch = new Map<number, () => void>();
  /** Removal subscribers close only the departing page's terminals, remote screen ports and watchers. */
  const removeListeners = new Set<(ctx: PageContext) => void>();
  /** Hidden contentsId staged for a same-window switch. Accept sender checks but exclude from window lists, focus selection and counts. */
  const staged = new Set<number>();
  let nextPageId = 0;
  let sequence = 0;

  const live = (entry: PageEntry): boolean => !entry.contents.isDestroyed() && !entry.window.isDestroyed();

  /** Until activate, exclude staged pages from pages(), count(), lastFocused(), byWindow() and windows(). */
  function add(window: BrowserWindow, contents: WebContents, targetId: string, options?: { staged?: boolean }): PageContext {
    const ctx: PageContext = { pageId: ++nextPageId, contentsId: contents.id, targetId };
    remove(ctx.contentsId);
    entries.set(ctx.contentsId, { ctx, window, contents });
    if (options?.staged) staged.add(ctx.contentsId);
    order.set(ctx.contentsId, ++sequence);
    const onFocus = (): void => { if (entries.get(ctx.contentsId)?.ctx === ctx) { order.set(ctx.contentsId, ++sequence); auxFront = null; } };
    window.on('focus', onFocus);
    unwatch.set(ctx.contentsId, () => { if (!window.isDestroyed()) window.removeListener('focus', onFocus); });
    return ctx;
  }

  function remove(contentsId: number): void {
    const removed = entries.get(contentsId);
    unwatch.get(contentsId)?.();
    unwatch.delete(contentsId);
    entries.delete(contentsId);
    order.delete(contentsId);
    staged.delete(contentsId);
    if (removed) for (const listener of [...removeListeners]) { try { listener(removed.ctx); } catch { /* Keep cleaning up if a listener fails. */ } }
  }

  /** Notify with the removed context on window closure or contents registration renewal. Return an unsubscribe function. */
  function onRemove(listener: (ctx: PageContext) => void): () => void {
    removeListeners.add(listener);
    return () => { removeListeners.delete(listener); };
  }

  /** Return context only for live registered contents sending from the main frame at the exact renderer URL. */
  function fromSender(event: IpcMainInvokeEvent | IpcMainEvent): PageContext | null {
    const entry = entries.get(event.sender.id);
    if (!entry || entry.contents !== event.sender || entry.contents.isDestroyed()) return null;
    const frame = event.senderFrame;
    if (!frame || frame !== entry.contents.mainFrame || frame.url !== deps.pageUrl) return null;
    return entry.ctx;
  }

  /** Check only workspace registration when callers handle frame validation separately, as for permission requests. */
  function ofContents(contents: WebContents | null | undefined): PageContext | null {
    if (!contents || contents.isDestroyed()) return null;
    const entry = entries.get(contents.id);
    return entry && entry.contents === contents ? entry.ctx : null;
  }

  function isLive(ctx: PageContext): boolean {
    const entry = entries.get(ctx.contentsId);
    return entry !== undefined && entry.ctx.pageId === ctx.pageId && !entry.contents.isDestroyed();
  }

  function entry(ctx: PageContext): PageEntry | null {
    return isLive(ctx) ? entries.get(ctx.contentsId) ?? null : null;
  }

  /** Live workspace pages excluding staged pages, optionally filtered by targetId. */
  function pages(targetId?: string): PageEntry[] {
    const result: PageEntry[] = [];
    for (const item of entries.values()) {
      if ((targetId === undefined || item.ctx.targetId === targetId) && !staged.has(item.ctx.contentsId) && live(item)) result.push(item);
    }
    return result;
  }

  /**
   * Activate a staged page. If replacing, remove the previous page in the same call so listeners clean up its ports, streams and subscriptions.
   * Inherit the previous focus order. Return false without changes for unstaged or removed pages.
   */
  function activate(ctx: PageContext, replacing?: PageContext): boolean {
    if (!staged.has(ctx.contentsId) || !isLive(ctx)) return false;
    const rank = replacing ? order.get(replacing.contentsId) : undefined;
    if (replacing && entries.get(replacing.contentsId)?.ctx.pageId === replacing.pageId) remove(replacing.contentsId);
    staged.delete(ctx.contentsId);
    if (rank !== undefined) order.set(ctx.contentsId, rank);
    return true;
  }

  /** Page staged in this frame for a same-window switch or null. */
  function stagedOf(window: BrowserWindow): PageEntry | null {
    for (const item of entries.values()) if (item.window === window && staged.has(item.ctx.contentsId)) return item;
    return null;
  }

  /** Live workspace pages in focus order, oldest first, for saving the window list. */
  function ordered(): PageEntry[] {
    return pages().sort((a, b) => (order.get(a.ctx.contentsId) ?? 0) - (order.get(b.ctx.contentsId) ?? 0));
  }

  function windows(): BrowserWindow[] {
    return pages().map(item => item.window);
  }

  /** Most recently focused workspace page or the latest registration if none received focus. */
  function lastFocused(targetId?: string): PageEntry | null {
    let best: PageEntry | null = null;
    let bestOrder = -1;
    for (const item of pages(targetId)) {
      const rank = order.get(item.ctx.contentsId) ?? 0;
      if (rank > bestOrder) { best = item; bestOrder = rank; }
    }
    return best;
  }

  function byWindow(window: BrowserWindow): PageEntry | null {
    for (const item of entries.values()) if (item.window === window && !staged.has(item.ctx.contentsId)) return item;
    return null;
  }

  /** Track child windows and their owning pages for app menu routing. Remove each child automatically on close. */
  const auxOwners = new Map<BrowserWindow, number>();
  function adoptAux(child: BrowserWindow, owner: PageContext): void {
    auxOwners.set(child, owner.contentsId);
    child.once('closed', () => { auxOwners.delete(child); });
    // Windows menu accelerators may miss focused children. Remember the owner on child focus for menu fallback. macOS and Linux report focus correctly.
    if (process.platform !== 'win32') return;
    const onAuxFocus = (): void => { auxFront = owner.contentsId; };
    child.on('focus', onAuxFocus);
    child.once('closed', () => { child.removeListener('focus', onAuxFocus); if (auxFront === owner.contentsId) auxFront = null; });
  }
  /** Windows-only menu fallback to the owner of the last focused child window. */
  function auxFrontOwner(): PageEntry | null {
    const found = auxFront === null ? null : entries.get(auxFront) ?? null;
    return found && !staged.has(found.ctx.contentsId) && live(found) ? found : null;
  }
  function ownerOfAux(child: BrowserWindow): PageEntry | null {
    const id = auxOwners.get(child);
    const found = id === undefined ? null : entries.get(id) ?? null;
    return found && !staged.has(found.ctx.contentsId) && live(found) ? found : null;
  }

  function count(): number {
    return pages().length;
  }

  return { add, activate, stagedOf, remove, onRemove, fromSender, ofContents, isLive, entry, pages, ordered, windows, lastFocused, byWindow, adoptAux, ownerOfAux, auxFrontOwner, count };
}

export type WindowRegistry = ReturnType<typeof createWindowRegistry>;
