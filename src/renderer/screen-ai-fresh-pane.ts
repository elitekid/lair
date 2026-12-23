import { app, livePane, refreshFailureCount, refreshPane, type Pane } from './state.js';

/**
 * Hidden windows skip conversation updates and may retain stale turns. Refresh just this pane before consulting its turn list.
 * Visible windows return 'ok' immediately. Return 'stale' on failure or after three seconds without using old turns, or 'gone' if the pane closes or switches conversations.
 * Share this readAloudStart pattern across reply folding, speech and conversation card commands while leaving readAloudStart unchanged.
 */
export const freshenHiddenPane = async (target: Pane): Promise<'ok' | 'stale' | 'gone'> => {
  if (!document.hidden) return 'ok';
  const sessionId = target.sessionId;
  if (!sessionId || target.showingNew || target.terminal) return 'ok';
  const failures = refreshFailureCount();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), 3000); });
  // For removed conversations the lightweight refresh merely schedules a full refresh. Wait for that refresh to clean up the pane too.
  const fetched = (async () => {
    await refreshPane(target, true);
    while (target.refreshing || target.refreshAgain) await (target.refreshAgain ?? target.refreshing);
    return 'ok' as const;
  })().catch(() => 'late' as const);
  const got = await Promise.race([fetched, limit]).finally(() => clearTimeout(timer));
  if (!livePane(target) || target.sessionId !== sessionId || target.showingNew) return 'gone';
  // Renderer-wide failure counts cannot identify panes. On any failure during the wait decline execution and suggest retry. A retry resolves false refusals without acting on stale turns.
  if (got === 'late' || app.backendUnavailable || refreshFailureCount() !== failures) return 'stale';
  return 'ok';
};
