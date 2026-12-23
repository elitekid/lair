/**
 * Scope renderer storage keys. Local and per-host guest windows share storage, so qualify chat, project and folder ID state
 * with the host ID in guest windows to prevent remote chat IDs from overwriting local pane layouts.
 */
export function hostScoped(key: string): string {
  const remote = (globalThis as { lair?: { remote?: { mode?: string; hostId?: string | null } } }).lair?.remote;
  return remote?.mode === 'remote' && remote.hostId ? `${key}@${remote.hostId}` : key;
}
