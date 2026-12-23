// Track the snapshot rulesStamp revision on every full or partial render in app.ts.
// The common rules panel and instruction and memory file views register handlers. Import only state to avoid UI module cycles.
import { app } from './state.js';

const handlers = new Set<() => void>();
let seenRulesStamp: number | undefined;

/** Register a revision change handler and return an unsubscribe function. */
export function onRulesStamp(handler: () => void): () => void {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}

/**
 * Compare only the numeric snapshot revision on each render. Use the first value solely as a baseline.
 * Notify handlers on changes. Handlers decide which visible views to reload.
 */
export function syncRulesStamp() {
  const stamp = app.snapshot?.rulesStamp;
  if (stamp === undefined || stamp === seenRulesStamp) return;
  const first = seenRulesStamp === undefined;
  seenRulesStamp = stamp;
  if (first) return;
  for (const handler of handlers) handler();
}
