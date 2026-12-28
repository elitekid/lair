import { renameSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { bindingIssue, effectiveKeys, removeStyleOverrides, sanitizeOverrides, validateOverrides } from '../logic/keybindings';
import { COMMAND_INFO, type CommandId } from '../shared/commands';
import type { IpcEventChannel } from '../shared/ipc-channels';
import { KEYBINDING_MAX_PER_COMMAND, LEADER_ALLOWED_CODE, LEADER_SET_COMMANDS, type KeybindingOverrides, type KeybindingSetResult } from '../shared/keybindings';
import type { IpcRegister } from './ipc-register';

/** Device-local shortcuts in <app data>/keybindings.json are never synced. */
const keybindingsPath = (dataDirectory: string): string => join(dataDirectory, 'keybindings.json');

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Whether sanitizing would lose content that saving never writes. Removed commands, newly protected keys and
 * conflicts with newer defaults or fixed leader keys come from app updates, so they do not count.
 */
function damaged(raw: unknown, mac: boolean): boolean {
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.overrides)) return true;
  const badEntry = Object.entries(raw.overrides).some(([name, keys]) => Object.hasOwn(COMMAND_INFO, name)
    && (!Array.isArray(keys) || keys.length > KEYBINDING_MAX_PER_COMMAND
      || keys.some(key => typeof key !== 'string' || bindingIssue(key, { mac, command: name as CommandId }) === 'invalid-key')));
  if (badEntry) return true;
  const leader = raw.leader;
  if (leader === undefined || leader === null) return false;
  if (!isRecord(leader)) return true;
  return LEADER_SET_COMMANDS.some(id => {
    const token = leader[id];
    return token !== undefined && (typeof token !== 'string' || !LEADER_ALLOWED_CODE.test(token.replace(/^Shift\+/, '')));
  });
}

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
  const temporary = `${path}.${process.pid}.tmp`;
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
      const raw = readStoredJson(path);
      if (raw === undefined) { adopt({ v: 1, overrides: {} }); return; }
      const migrated = removeStyleOverrides(raw);
      if (damaged(raw, deps.mac)) {
        new StoredFileUnreadableError(path);
        keepFile = true;
      }
      if (migrated && !keepFile) {
        try {
          writeFileSync(temporary, JSON.stringify(raw), { mode: 0o600 });
          renameSync(temporary, path);
        } catch { /* Use the migrated bindings even on a read-only device. */ }
      }
      adopt(sanitizeOverrides(raw, platform));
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
      await writeFile(temporary, JSON.stringify(checked.value), { mode: 0o600 });
      await rename(temporary, path);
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
