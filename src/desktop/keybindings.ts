import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { effectiveKeys, removeStyleOverrides, sanitizeOverrides, validateOverrides } from '../logic/keybindings';
import type { CommandId } from '../shared/commands';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { KeybindingOverrides, KeybindingSetResult } from '../shared/keybindings';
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
  const temporary = `${path}.${process.pid}.tmp`;
  let current: KeybindingOverrides = { v: 1, overrides: {} };
  let effective: Record<CommandId, string[]> = effectiveKeys(current, platform);
  let queue: Promise<unknown> = Promise.resolve();

  function adopt(value: KeybindingOverrides): void {
    current = value;
    effective = effectiveKeys(value, platform);
  }

  function load(): void {
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (removeStyleOverrides(raw)) {
        try {
          writeFileSync(temporary, JSON.stringify(raw), { mode: 0o600 });
          renameSync(temporary, path);
        } catch { /* Use the migrated bindings even on a read-only device. */ }
      }
      adopt(sanitizeOverrides(raw, platform));
    } catch { adopt({ v: 1, overrides: {} }); }
  }

  function broadcast(value: KeybindingOverrides): void {
    deps.toAll(CHANGED, value);
  }

  async function save(next: unknown, base: unknown): Promise<KeybindingSetResult> {
    const checked = validateOverrides(next, platform);
    if (!checked.ok) return checked;
    if (JSON.stringify(checked.value) === JSON.stringify(current)) return checked;
    if (base !== undefined && JSON.stringify(base) !== JSON.stringify(current)) return { ok: false, code: 'changed-meanwhile' };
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
