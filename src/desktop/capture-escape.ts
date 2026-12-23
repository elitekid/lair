import { globalShortcut } from 'electron';

// Register global Esc for cancellation only while the picker overlay or recording bar is open.
// The bar cannot take focus and another display or app may have focus during selection, so local keydown can miss Esc.
// Only one capture or recording holds the claim and Esc. Always call the returned release function. Repeated calls are safe.
const ESCAPE = 'Escape';

export function holdCaptureEscape(onEscape: () => void, log: (line: string) => void): () => void {
  let held = false;
  try {
    held = globalShortcut.register(ESCAPE, onEscape) && globalShortcut.isRegistered(ESCAPE);
  } catch (error) { log(`capture escape register failed · ${(error as Error)?.message ?? error}`); }
  if (!held) log('capture escape not registered (taken by another app or unsupported)');
  return (): void => {
    if (!held) return;
    held = false;
    try { globalShortcut.unregister(ESCAPE); } catch { /* Already unregistered. */ }
  };
}
