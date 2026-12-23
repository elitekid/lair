// Notify other components in this view (permissions dialog, vault sheet and settings) of user changes to browser permissions, vault or storage mode.
// Keep this limited to five changes. Only explicit user edits or deletions trigger notifications, with no timers or watchers.

/**
 * Change type and key. origins covers allowed sites and risky actions, site clears device permissions, vault clears logins, never-save entries, codes or profiles (all keyed by project).
 * clear removes site data by project key. storage changes the storage mode and uses an empty key.
 */
export type BrowserManaged = { kind: 'origins' | 'site' | 'vault' | 'clear' | 'storage'; key: string };

/**
 * Check whether the change affects the recipient's storage. site, vault and clear apply if keys match or all projects currently share storage.
 * origins always requires matching project keys. storage always applies. The recipient passes storageModeNow() to avoid a circular dependency.
 */
export function sameStore(change: BrowserManaged, key: string, mode: 'project' | 'shared' | null): boolean {
  if (change.kind === 'storage') return true;
  if (change.kind === 'origins') return change.key === key;
  return change.key === key || mode === 'shared';
}

/** Ignore notifications from the receiving component itself (source), which has already refreshed. */
type Listener = (change: BrowserManaged, source?: unknown) => void;

const listeners = new Set<Listener>();

export function notifyBrowserManaged(change: BrowserManaged, source?: unknown): void {
  for (const fn of Array.from(listeners)) {
    try { fn(change, source); } catch { /* Keep a failing subscriber from blocking the others. */ }
  }
}

/** Subscribe and return an unsubscribe function. */
export function onBrowserManaged(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
