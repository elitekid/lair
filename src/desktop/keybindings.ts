import { processes } from '../backend/process-native';
import { join } from 'node:path';
import { StoredFileUnreadableError } from '../backend/stored-file';
import { bindingIssue, effectiveKeys, sanitizeOverrides, validateOverrides } from '../logic/keybindings';
import { COMMAND_INFO, type CommandId } from '../shared/commands';
import type { IpcEventChannel } from '../shared/ipc-channels';
import { KEYBINDING_MAX_PER_COMMAND, LEADER_ALLOWED_CODE, LEADER_SET_COMMANDS, type KeybindingOverrides, type KeybindingSetResult } from '../shared/keybindings';
import type { IpcRegister } from './ipc-register';

/** Device-local shortcuts in <app data>/keybindings.json are never synced. */
const keybindingsPath = (dataDirectory: string): string => join(dataDirectory, 'keybindings.json');


const CHANGED: IpcEventChannel = 'lair:keybindings-changed';

export interface KeybindingStoreDeps {
  dataDirectory: string;
  mac: boolean;
  /** Rebuild the app menu after a successful save changes the value. */
  onChange: (value: KeybindingOverrides) => void;
  /** Broadcast changes to all work pages, excluding auxiliary windows. */
  toAll: (channel: typeof CHANGED, value: KeybindingOverrides) => void;
}

/**
 * Read overrides synchronously once at startup. Default to empty on missing or corrupt files and discard invalid entries individually.
 * Serialize set calls, validate, write a temporary file and rename it. Remote windows also use local settings, so skip forwarding.
 */
export function createKeybindingStore(deps: KeybindingStoreDeps) {
  const platform = { mac: deps.mac, web: false };
  const path = keybindingsPath(deps.dataDirectory);
  let current: KeybindingOverrides = { v: 1, overrides: {} };
  let effective: Record<CommandId, string[]> = effectiveKeys(current, platform);
  let queue: Promise<unknown> = Promise.resolve();

  function adopt(value: KeybindingOverrides): void {
    current = value;
    effective = effectiveKeys(value, platform);
  }

  /** Set when the file could not be read in full, so this run never replaces it. */
  let keepFile = false;

  function load(): void {
    keepFile = false;
    try {
      const file = processes().keybindingsRead(path, Object.keys(COMMAND_INFO), LEADER_SET_COMMANDS, KEYBINDING_MAX_PER_COMMAND);
      // Use the same key grammar as the editor. Protected keys are still well-formed.
      keepFile = file.unreadable || file.keys.some(({ key, command }) => bindingIssue(key, { mac: deps.mac, command }) === 'invalid-key')
        || file.leaders.some(code => !LEADER_ALLOWED_CODE.test(code));
      if (keepFile) void new StoredFileUnreadableError(path);
      if (file.migrated && !keepFile) {
        try { processes().keybindingsMigrate(path, process.pid, file.json); }
        catch { /* Use the migrated bindings even on a read-only device. */ }
      }
      adopt(sanitizeOverrides(JSON.parse(file.json), platform));
    } catch {
      keepFile = true;
      adopt({ v: 1, overrides: {} });
    }
  }

  function broadcast(value: KeybindingOverrides): void {
    deps.toAll(CHANGED, value);
  }

  async function save(next: unknown, base: unknown): Promise<KeybindingSetResult> {
    const checked = validateOverrides(next, platform);
    if (!checked.ok) return checked;
    if (JSON.stringify(checked.value) === JSON.stringify(current)) return checked;
    if (base !== undefined && JSON.stringify(base) !== JSON.stringify(current)) return { ok: false, code: 'changed-meanwhile' };
    if (keepFile) return { ok: false, code: 'write-failed' };
    try {
      if (!await processes().keybindingsSave(path, process.pid, JSON.stringify(checked.value))) return { ok: false, code: 'write-failed' };
    } catch { return { ok: false, code: 'write-failed' }; }
    adopt(checked.value);
    deps.onChange(checked.value);
    broadcast(checked.value);
    return checked;
  }

  function set(next: unknown, base: unknown): Promise<KeybindingSetResult> {
    const run = queue.then(() => save(next, base));
    queue = run.catch(() => undefined);
    return run;
  }

  load();
  return {
    value: (): KeybindingOverrides => current,
    /** Effective keys per command on this desktop. */
    effective: (): Record<CommandId, string[]> => effective,
    /** Shared by both modes. Reread on registration in case a backup restore replaced the file. */
    registerIpc(ipc: Pick<IpcRegister, 'handle'>): void {
      load();
      ipc.handle('lair:keybindings-get', () => current);
      ipc.handle('lair:keybindings-set', (_event, next: unknown, base?: unknown) => set(next, base));
    },
  };
}

export type KeybindingStore = ReturnType<typeof createKeybindingStore>;
