// Select default session localStorage keys to copy once when creating a remote target session.
// Keep this dependency-free so the hidden dump page preload and main process session manager share the same rules.

/**
 * Guest windows store session, project and pane set keys as <key>@<host ID> via hostScoped in src/renderer/storage-scope.ts.
 * Skip unsuffixed local keys so remote sessions start with defaults.
 */
export const hostSuffix = (hostId: string): string => `@${hostId}`;

/**
 * Copy shared device preferences even without suffixes so remote windows initially reflect local choices.
 * Exclude lair-next.dictation-microphone.v1 because microphone device IDs vary by session.
 */
export const DEVICE_COPY_KEYS: readonly string[] = ['lair-next.read-aloud.v1', 'lair-next.dictation-anywhere.v1'];

/** Should this key be copied to the host session? */
export function copiesToHost(key: string, hostId: string): boolean {
  return key.endsWith(hostSuffix(hostId)) || DEVICE_COPY_KEYS.includes(key);
}

/** Per-copy key and character limits. Collect entries in order until a limit is reached. */
export const COPY_MAX_KEYS = 400;
export const COPY_MAX_CHARS = 4 * 1024 * 1024;
