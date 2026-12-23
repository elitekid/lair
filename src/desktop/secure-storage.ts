// Wrap Electron safeStorage with the same interface and gate synchronous keyring access.
// On Linux GNOME (gnome_libsecret), synchronous isEncryptionAvailable() blocks the main thread until the user creates or unlocks a keyring.
// KWallet (kwallet, kwallet5 and kwallet6) also blocks on wallet prompts with a 25-second D-Bus timeout.
// For these backends, enable synchronous calls only after isAsyncEncryptionAvailable and encryptStringAsync establish 'ready'.
// Delegate immediately elsewhere (macOS, Windows, basic_text, unknown, etc.). Never fall back to plaintext or a fixed key.
import { app, safeStorage as electronStorage } from 'electron';

type Gate = 'idle' | 'checking' | 'ready' | 'unavailable';

interface GateShared {
  state: Gate;
  /** Cache whether gating applies on first check. Before app readiness, skip the check and assume no gate. */
  gated: boolean | null;
  listeners: Array<() => void>;
  waiters: Array<() => void>;
}

// main.cjs and remote-guest.cjs load separate copies of this module in one process.
// Share state and waiters across both bundles through globalThis.
const GATE_KEY = Symbol.for('lair.secureStorageGate');
const globalSlot = globalThis as unknown as Record<symbol, GateShared | undefined>;
const shared: GateShared = globalSlot[GATE_KEY] ?? (globalSlot[GATE_KEY] = { state: 'idle', gated: null, listeners: [], waiters: [] });

const GATED_BACKENDS = ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'];

function isGated(): boolean {
  if (shared.gated !== null) return shared.gated;
  if (process.platform !== 'linux') return (shared.gated = false);
  if (!app.isReady()) return false;
  try { shared.gated = GATED_BACKENDS.includes(electronStorage.getSelectedStorageBackend()); } catch { shared.gated = false; }
  return shared.gated;
}

function settle(next: 'ready' | 'unavailable'): void {
  shared.state = next;
  const wake = shared.waiters;
  shared.waiters = [];
  for (const resolve of wake) resolve();
  // Clear subscriptions on both outcomes, including failure. Invoke only when ready.
  const called = shared.listeners;
  shared.listeners = [];
  if (next !== 'ready') return;
  for (const listener of called) {
    try { listener(); } catch { /* Isolate subscriber failures. */ }
  }
}

/** Start one asynchronous check. An unresolved promise leaves the state 'checking' without blocking the app. */
function startCheck(): void {
  if (shared.state !== 'idle') return;
  shared.state = 'checking';
  void (async () => {
    try {
      if (!(await electronStorage.isAsyncEncryptionAvailable())) return settle('unavailable');
      const sealed = await electronStorage.encryptStringAsync('lair');
      settle(sealed.subarray(0, 3).toString('latin1') === 'v11' ? 'ready' : 'unavailable');
    } catch { settle('unavailable'); }
  })();
}

function requireReady(): void {
  if (shared.state === 'ready') return;
  throw new Error('secure storage is not ready');
}

export const safeStorage = {
  isEncryptionAvailable(): boolean {
    if (!isGated() || shared.state === 'ready') return electronStorage.isEncryptionAvailable();
    if (shared.state === 'idle' && app.isReady()) startCheck();
    return false;
  },
  /** Report whether an asynchronous check is pending without starting one. */
  isChecking: (): boolean => shared.state === 'checking',
  getSelectedStorageBackend: (): ReturnType<typeof electronStorage.getSelectedStorageBackend> => electronStorage.getSelectedStorageBackend(),
  encryptString(plainText: string): Buffer {
    if (isGated()) requireReady();
    return electronStorage.encryptString(plainText);
  },
  decryptString(encrypted: Buffer): string {
    if (isGated()) requireReady();
    return electronStorage.decryptString(encrypted);
  },
  isAsyncEncryptionAvailable: (): Promise<boolean> => electronStorage.isAsyncEncryptionAvailable(),
  encryptStringAsync: (plainText: string): Promise<Buffer> => electronStorage.encryptStringAsync(plainText),
  decryptStringAsync: (encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }> => electronStorage.decryptStringAsync(encrypted),
};

/** Invoke once on transition to 'ready'. Skip if already ready or ungated. Return an unsubscribe function. */
export function onSecureStorageReady(listener: () => void): () => void {
  if (!isGated() || shared.state === 'ready') return () => {};
  shared.listeners.push(listener);
  return () => { shared.listeners = shared.listeners.filter(item => item !== listener); };
}

/** Cancellable wait. When ungated, ready or unavailable, call run immediately and return a no-op unsubscribe function.
 * Otherwise start the check and call once on either outcome. Unsubscribing removes the waiter. */
export function afterSecureStorageCheck(run: () => void): () => void {
  if (!isGated() || shared.state === 'ready' || shared.state === 'unavailable') {
    run();
    return () => {};
  }
  shared.waiters.push(run);
  if (shared.state === 'idle' && app.isReady()) startCheck();
  return () => { shared.waiters = shared.waiters.filter(item => item !== run); };
}
