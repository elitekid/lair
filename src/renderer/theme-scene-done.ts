// Emit theme-motion.ts done once whenever a visible conversation transitions from working to finished.
// Only transitions count, so rerendering or switching conversations does not retrigger the event.
// Each snapshot produces several notifications. Process only updates that replace the conversation list.
// Even unchanged refreshes create new arrays. Compare only conversations visible in panes against the previous list. Subscribe only during scene playback.
import { visibleSessionIds } from './attention.js';
import { isBusy } from './session-working.js';
import { app, onStateAccepted } from './state.js';

export function watchVisibleDone(done: () => void): () => void {
  let seen = app.snapshot?.sessions;
  return onStateAccepted(() => {
    const sessions = app.snapshot?.sessions;
    if (sessions === seen) return;
    const before = seen;
    seen = sessions;
    for (const id of visibleSessionIds()) {
      const old = before?.find(summary => summary.id === id);
      if (!old || !isBusy(old)) continue;
      const now = sessions?.find(summary => summary.id === id);
      if (!now || !isBusy(now)) done();
    }
  });
}
