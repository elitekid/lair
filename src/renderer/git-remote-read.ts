// Briefly share pending read-remote requests per folder because each backend read spawns several Git processes.
type RemoteRead = ReturnType<typeof window.lair.changes>;

/** Maximum sharing window per folder in milliseconds. */
const SHARE_MS = 1000;

/** Pending requests keyed by folder without trailing separators. Remove on completion to prevent result reuse. */
const pending = new Map<string, { startedAt: number; promise: RemoteRead }>();

const trim = (path: string) => path.replace(/[\\/]+$/, '');

/** Share pending lightweight header badge requests (read-badge) the same way. */
const pendingBadge = new Map<string, { startedAt: number; promise: RemoteRead }>();

/** Pending lightweight toolbar reads (read-remote light) omit addresses. Keep separate from full reads (pending). */
const pendingLight = new Map<string, { startedAt: number; promise: RemoteRead }>();

/** Reuse a pending Promise up to 1000 ms after start unless fresh forces a new request. Remove from the map on completion. */
function shared(map: typeof pending, folder: string, kind: 'read-remote' | 'read-badge', fresh: boolean | undefined, light?: boolean): RemoteRead {
  const key = trim(folder);
  const now = Date.now();
  const current = map.get(key);
  if (!fresh && current && now - current.startedAt <= SHARE_MS) return current.promise;
  const promise = window.lair.changes({ kind, folder, ...(light ? { light: true } : {}), reuse: !fresh });
  const entry = { startedAt: now, promise };
  map.set(key, entry);
  const release = () => { if (map.get(key) === entry) map.delete(key); };
  promise.then(release, release);
  return promise;
}

/** Reuse a pending Promise up to 1000 ms after start. Always send a new request for fresh reads after changes. */
export function readRemoteShared(folder: string, options?: { fresh?: boolean }): RemoteRead {
  return shared(pending, folder, 'read-remote', options?.fresh);
}

/** Lightweight toolbar reads skip remote addresses and last check times. Share similarly but track separately from full reads. */
export function readRemoteLightShared(folder: string, options?: { fresh?: boolean }): RemoteRead {
  // Reuse a full read started within one second for the same folder because it includes the lightweight result. Never use a lightweight read for a full one.
  const full = pending.get(trim(folder));
  if (!options?.fresh && full && Date.now() - full.startedAt <= SHARE_MS) return full.promise;
  return shared(pendingLight, folder, 'read-remote', options?.fresh, true);
}

/** Share read-badge requests for the header like readRemoteShared. */
export function readBadgeShared(folder: string, options?: { fresh?: boolean }): RemoteRead {
  return shared(pendingBadge, folder, 'read-badge', options?.fresh);
}

/** After commits, pulls, pushes, branch or worktree changes, etc., clear earlier pending entries so new reads cannot join them. Clear all if the folder is unknown. */
export function forgetRemoteRead(folder?: string): void {
  if (folder === undefined) { pending.clear(); pendingBadge.clear(); pendingLight.clear(); return; }
  const key = trim(folder);
  pending.delete(key);
  pendingLight.delete(key);
  pendingBadge.delete(key);
}
