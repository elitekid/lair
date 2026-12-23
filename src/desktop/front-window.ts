import { BrowserWindow } from 'electron';
import type { AppCommand, AttentionTarget, FindAction } from '../shared/contracts';
import type { Send } from './targets/send';
import type { PageEntry, WindowRegistry } from './targets/window-registry';
import { testHidden } from './test-hidden';

export interface FrontWindowDeps {
  registry: Pick<WindowRegistry, 'lastFocused' | 'byWindow' | 'ownerOfAux' | 'auxFrontOwner'>;
  send: Pick<Send, 'toOwner'>;
  /** Workspace window target ID for this run ('local' or the host ID in guest mode). */
  targetId: string;
  /** Show one window, creating it if needed. */
  createWindow(): void;
  /** True during or after shutdown. Notification opens must skip window creation then. */
  unavailable(): boolean;
}

/**
 * For sends without a requesting window (menu commands, find, diagnostics and notifications), select once and pin delivery to that page context.
 * Resolve the foreground window across multiple workspaces.
 */
export function createFrontWindow(deps: FrontWindowDeps) {
  /**
   * Use the focused workspace page, the workspace owning a focused separate browser window, or the last foreground workspace on any computer. Return null if absent.
   * Keep all targets eligible so menu commands follow the foreground window's local or connected target.
   */
  function front(): PageEntry | null {
    const focused = BrowserWindow.getFocusedWindow();
    return (focused ? deps.registry.byWindow(focused) ?? deps.registry.ownerOfAux(focused) : null) ?? deps.registry.auxFrontOwner() ?? deps.registry.lastFocused();
  }

  /** Return the foreground window or create one if missing. */
  function frontOrCreate(): PageEntry | null {
    const page = front();
    if (page) return page;
    deps.createWindow();
    return front();
  }

  /**
   * For the diagnostics menu command, open a window if needed. The renderer opens diagnostics settings and generates the report immediately.
   * Preload buffers requests until the renderer is ready.
   */
  function showDiagnostics(): void {
    const page = frontOrCreate();
    if (!page) return;
    const target = page.window;
    if (!testHidden()) {
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    }
    deps.send.toOwner(page.ctx, 'lair:show-diagnostics');
  }

  /**
   * Forward menu commands to the renderer. Send tab commands only to visible windows.
   * For app commands create a window or restore a minimized one as needed. Preload buffers commands until ready.
   */
  function sendCommand(command: AppCommand, notKey = false): void {
    // Like tab commands, send workspace switches only to visible windows.
    if (command === 'close-tab' || command === 'next-tab' || command === 'previous-tab' || command.startsWith('workspace-')) {
      const page = front();
      if (!page || !page.window.isVisible() || page.window.isMinimized()) return;
      deps.send.toOwner(page.ctx, 'lair:command', command, notKey);
      return;
    }
    const page = frontOrCreate();
    if (!page) return;
    const target = page.window;
    if (testHidden()) { /* Forward commands without showing hidden test windows. */ }
    else if (target.isMinimized()) target.restore();
    else if (!target.isVisible()) target.show();
    deps.send.toOwner(page.ctx, 'lair:command', command, notKey);
  }

  /** Route the three Find menu commands to conversation search in the foreground window. */
  function sendFind(find: FindAction): void {
    const page = front();
    if (page) deps.send.toOwner(page.ctx, 'lair:find', find);
  }

  /** Open a location from a notification or list in the last foreground local window or a new one. Wait for renderer readiness. */
  function openTarget(target: AttentionTarget): void {
    if (deps.unavailable()) return;
    deps.createWindow();
    const page = deps.registry.lastFocused(deps.targetId);
    if (!page) return;
    const send = (): void => { deps.send.toOwner(page.ctx, 'lair:open-target', target); };
    if (page.contents.isLoading()) page.contents.once('did-finish-load', send);
    else send();
  }

  function showCaptureShortcuts(outside: boolean): void {
    if (deps.unavailable()) return;
    deps.createWindow();
    const page = front();
    if (!page) return;
    const send = (): void => {
      if (outside) deps.send.toOwner(page.ctx, 'lair:command', 'settings-general', true, 'capture-shortcut');
      else deps.send.toOwner(page.ctx, 'lair:command', 'keyboard-shortcuts', true);
    };
    if (page.contents.isLoading()) page.contents.once('did-finish-load', send);
    else send();
  }

  return { sendCommand, sendFind, showDiagnostics, showCaptureShortcuts, openTarget };
}
