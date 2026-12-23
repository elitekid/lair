// Browser controls, workspace buttons and commands share one back/forward history for conversations.
// renderer/session-history.ts owns navigation plans and the cursor. This layer relays history.state.lairNav and popstate.
// Load from work.ts after app.ts has cleared invite codes and OIDC errors from the hash.
import { closePeekOnBack, navBase, navCursor, navEnd, onNavPush, seekTo, setSeekDriver } from '../renderer/session-history';

interface LairNav { epoch: string; i: number }

/** One marker per document distinguishes entries from other documents. HTTP pages cannot rely on crypto.randomUUID. */
const makeEpoch = (): string => `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

function navOf(state: unknown): LairNav | null {
  const nav = (state as { lairNav?: Partial<LairNav> } | null)?.lairNav;
  return nav && typeof nav.epoch === 'string' && typeof nav.i === 'number' && Number.isFinite(nav.i) ? { epoch: nav.epoch, i: nav.i } : null;
}

/** Update only lairNav, preserving other history.state fields. */
function stateWith(nav: LairNav): Record<string, unknown> {
  const current = history.state;
  return { ...(current && typeof current === 'object' ? current : {}), lairNav: nav };
}

/** Start syncing and return a cleanup function. Keep listeners on persisted pagehide so they survive restoration. */
export function wireWebSessionHistory(): () => void {
  const epoch = makeEpoch();
  // Measure distance from the browser entry index. After trimming old entries the app cursor can be higher because it stops at base.
  let browserAt = navCursor();
  const stampCurrent = () => { browserAt = navCursor(); history.replaceState(stateWith({ epoch, i: browserAt }), ''); };
  stampCurrent();

  // Only newly opened conversations push entries. Replaying navigation adds none.
  const stopPush = onNavPush(cursor => { browserAt = cursor; history.pushState({ lairNav: { epoch, i: cursor } }, '', location.href); });
  const onPopState = (event: PopStateEvent) => {
    const nav = navOf(event.state);
    if (nav && nav.epoch === epoch) {
      const from = browserAt;
      // Return to the same browser entry after closing the panel without consuming set history.
      if (nav.i === from) return;
      if (nav.i < from && closePeekOnBack()) {
        history.go(from - nav.i);
        return;
      }
      const applied = seekTo(nav.i);
      // Below base the app cursor stops. Renumber the current entry to match it so the next push stays consecutive.
      if (navCursor() !== nav.i) { stampCurrent(); return; }
      browserAt = nav.i;
      // If another pane shows the conversation or it was deleted, replay leaves the UI unchanged. Skip one more entry in the same direction as on desktop.
      if (applied === 0) {
        if (nav.i < from && nav.i > navBase()) history.go(-1);
        else if (nav.i > from && nav.i < navEnd()) history.go(1);
      }
    }
    else stampCurrent();
  };
  window.addEventListener('popstate', onPopState);
  // Only navigate a nonzero distance because history.go(0) reloads the page.
  setSeekDriver(target => {
    const delta = target - browserAt;
    if (delta !== 0) history.go(delta);
  });

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    stopPush();
    window.removeEventListener('popstate', onPopState);
    window.removeEventListener('pagehide', onPageHide);
    setSeekDriver(null);
  };
  const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) release(); };
  window.addEventListener('pagehide', onPageHide);
  return release;
}
