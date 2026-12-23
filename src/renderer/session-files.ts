// Share simultaneous work material and file library requests with identical conversation, filters and since.
// Each view manages its own response validity ID, since, failure handling and batching delay.
import type { SessionFileFilter, SessionFileList } from '../shared/contracts.js';

/** Track pending queries only. Never cache completed results. */
const inflight = new Map<string, Promise<SessionFileList>>();
let listening = false;

function keyOf(sessionId: string | null, filter: SessionFileFilter): string {
  return JSON.stringify([sessionId, filter.query ?? '', filter.source ?? '', filter.kind ?? '', Boolean(filter.hideBroken), Boolean(filter.unused), Boolean(filter.forRestart), filter.since ?? null]);
}

export function listSessionFilesShared(sessionId: string | null, filter: SessionFileFilter): Promise<SessionFileList> {
  if (!listening && typeof window.lair.onChanged === 'function') {
    listening = true;
    // Clear on notification so later requests cannot join earlier ones and receive stale lists. Pending promises still settle normally.
    window.lair.onChanged(() => { inflight.clear(); });
  }
  const key = keyOf(sessionId, filter);
  const running = inflight.get(key);
  if (running) return running;
  const promise: Promise<SessionFileList> = window.lair.listSessionFiles(sessionId, filter).finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}
