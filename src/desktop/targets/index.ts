import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { createSend } from './send';
import { createWindowRegistry, type WindowRegistry, type WindowRegistryDeps } from './window-registry';

/** Create the workspace window registry and three renderer send functions together in one call from main.ts. */
export function createTargets(deps: WindowRegistryDeps) {
  const registry = createWindowRegistry(deps);
  return { registry, send: createSend(registry) };
}

/**
 * Resolve the sender's window through the registry. Return null if unregistered, closed or preparing to close.
 * Block saving and importing only in the closing window.
 */
export function createWindowOf(deps: { registry: Pick<WindowRegistry, 'fromSender' | 'entry'>; windowClosing(contentsId: number): boolean }) {
  return (event: IpcMainInvokeEvent | IpcMainEvent): BrowserWindow | null => {
    const ctx = deps.registry.fromSender(event);
    if (!ctx) return null;
    const window = deps.registry.entry(ctx)?.window;
    if (!window || window.isDestroyed()) return null;
    if (deps.windowClosing(ctx.contentsId)) return null;
    return window;
  };
}
