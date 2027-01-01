import { processes } from '../backend/process-native';
import { lifeError } from '../backend/process-native-life';
import { join } from 'node:path';
import type { BrowserStorageMode, BrowserStorageSwitch } from '../shared/browser-origins';

/**
 * This module exclusively owns the device-wide browser storage setting.
 * 'project' isolates projects by default. 'shared' uses one store across projects. Main and guest browsers share the same settings owner.
 */
export type { BrowserStorageMode, BrowserStorageSwitch };

const FILE_NAME = 'browser-storage.json';

export const isBrowserStorageMode = (value: unknown): value is BrowserStorageMode => value === 'project' || value === 'shared';

export interface BrowserStorage {
  /** Current cached mode. Read the file only once. */
  mode(): BrowserStorageMode;
  /**
   * Return busy without changes if any participant reports idle false.
   * Otherwise persist first, throwing without changes on failure, then await all participants switching. Return ok immediately if unchanged.
   */
  set(next: BrowserStorageMode): Promise<BrowserStorageSwitch>;
  /** Subscribe to changes and return an unsubscribe function. set awaits handler promises. */
  subscribe(listener: (mode: BrowserStorageMode) => Promise<void> | void): () => void;
  /** Register a readiness check returning false during agent calls. Return an unregister function. */
  gate(idle: () => boolean): () => void;
}

const stores = new Map<string, BrowserStorage>();

/** Browsers pointing to the same data directory share a single owner. */
export function browserStorage(dataDirectory: string, log: (line: string) => void = () => undefined): BrowserStorage {
  const existing = stores.get(dataDirectory);
  if (existing) return existing;
  const filePath = join(dataDirectory, FILE_NAME);
  const saved = processes().deviceRead(filePath, 'browser', [], [], false, false);
  let current: BrowserStorageMode = 'project';
  try {
    if (saved.fault.call) throw lifeError(saved.fault);
    // Let V8 format the original parse or null access error for the log.
    if (saved.problem) void JSON.parse(saved.problem === 'null' ? 'null' : saved.json).version;
    else current = saved.json as BrowserStorageMode;
  } catch (error) {
    log(`브라우저 저장 공간 설정을 읽지 못해 프로젝트별로 시작해 · ${(error as Error)?.message ?? error}`);
  }
  const listeners = new Set<(mode: BrowserStorageMode) => Promise<void> | void>();
  const gates = new Set<() => boolean>();
  const write = (mode: BrowserStorageMode): void => {
    const fault = processes().deviceWrite(filePath, 'browser', JSON.stringify(mode), process.pid);
    if (fault.call) throw lifeError(fault);
  };
  const store: BrowserStorage = {
    mode: () => current,
    async set(next) {
      if (next === current) return { ok: true };
      for (const idle of gates) if (!idle()) return { ok: false, reason: 'busy' };
      write(next);
      current = next;
      // No await so far, so gate checks and participant locking occur in the same turn.
      const waits = [...listeners].map(listener => {
        try { return Promise.resolve(listener(next)); } catch (error) { return Promise.reject(error); }
      });
      const settled = await Promise.allSettled(waits);
      for (const item of settled) if (item.status === 'rejected') log(`브라우저 저장 공간 전환 중 오류 · ${(item.reason as Error)?.message ?? item.reason}`);
      return { ok: true };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    gate(idle) {
      gates.add(idle);
      return () => { gates.delete(idle); };
    },
  };
  stores.set(dataDirectory, store);
  return store;
}
