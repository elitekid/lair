import type { PageContext, WindowRegistry } from './targets/window-registry';

export interface RemoteStatusShownDeps {
  registry: Pick<WindowRegistry, 'lastFocused' | 'entry' | 'onRemove'>;
  log(line: string): void;
}

/**
 * Wait for the host window to render the control lock before sending the first remote frame.
 * Only pages targeting this computer receive lair:remote-status via toLocal, so only their acknowledgments count.
 * Pin the frontmost local page when waiting starts. Finish if none exists or the page is removed.
 */
export function createRemoteStatusShown(deps: RemoteStatusShownDeps) {
  /** Remote status sequence sent to the host window. */
  let sent = 0;
  /** Per-page sequence acknowledging the rendered control lock. Only that page's acknowledgment confirms its secrets are hidden. */
  const shownBy = new WeakMap<PageContext, number>();
  /**
   * Share one render promise and advance its target sequence on repeated calls. Opening and closing remote viewing during a window stall
   * cannot accumulate waits or subscriptions. The screen host checks session identity to discard waits from ended sessions.
   */
  let waiting: { ctx: PageContext; target: number; promise: Promise<void>; finish: (delay: number) => void } | null = null;

  /** Increment and return the sequence once per status sent. */
  const nextSeq = (): number => ++sent;

  /**
   * Wait for the pinned page to render the latest control lock. Finish immediately if no local page is visible.
   * Allow extra time for earlier frames in the capture pipeline. Withhold video indefinitely if a stalled page never acknowledges rendering
   * because its last frame may contain secrets. Finish when the renderer dies, the window closes or hides, or the page is removed.
   */
  function wait(): Promise<void> {
    const front = deps.registry.lastFocused('local');
    const entry = front ? deps.registry.entry(front.ctx) : null;
    // A dead renderer will send neither a render acknowledgment nor another crash event.
    if (!entry || entry.window.isDestroyed() || !entry.window.isVisible() || entry.window.isMinimized() || entry.contents.isCrashed()) return Promise.resolve();
    if (waiting) {
      waiting.target = Math.max(waiting.target, sent);
      return waiting.promise;
    }
    if ((shownBy.get(entry.ctx) ?? 0) >= sent) return Promise.resolve();
    const { ctx, window, contents } = entry;
    let finish!: (delay: number) => void;
    const promise = new Promise<void>(resolve => {
      let settled = false;
      finish = (delay: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(slow);
        waiting = null;
        stopRemove();
        if (!contents.isDestroyed()) contents.off('render-process-gone', gone);
        if (!window.isDestroyed()) { window.off('hide', gone); window.off('minimize', gone); }
        window.off('closed', gone);
        setTimeout(resolve, delay);
      };
      const gone = () => finish(0);
      const stopRemove = deps.registry.onRemove(removed => { if (removed.pageId === ctx.pageId) gone(); });
      const slow = setTimeout(() => deps.log('원격 화면 · 호스트 창이 3초 넘게 가린 화면을 그렸다고 알리지 않아 영상을 보내지 않고 기다려.'), 3000);
      contents.once('render-process-gone', gone);
      window.once('hide', gone);
      window.once('minimize', gone);
      window.once('closed', gone);
    });
    waiting = { ctx, target: sent, promise, finish };
    return promise;
  }

  /** Handle lair:remote-status-shown after rendering the control lock. Finish waiting when the pinned page acknowledges it. */
  function onShown(ctx: PageContext | null, seq: unknown): void {
    if (!ctx || typeof seq !== 'number' || !Number.isInteger(seq) || seq > sent) return;
    const shown = Math.max(shownBy.get(ctx) ?? 0, seq);
    shownBy.set(ctx, shown);
    if (waiting && waiting.ctx.pageId === ctx.pageId && waiting.target <= shown) waiting.finish(120);
  }

  return { nextSeq, wait, onShown };
}
