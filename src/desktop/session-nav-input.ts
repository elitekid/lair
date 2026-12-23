// Map mouse back and forward app-command events to session navigation.
// Only Windows and Linux emit these window events.
import type { BrowserWindow, WebContents } from 'electron';

/**
 * Attach an app-command listener to the main window. Return a cleanup function and detach automatically on close.
 * Resolve the active WebContentsView through page because switching within a window replaces the renderer page.
 */
export function wireSessionNavInput(window: BrowserWindow, page: () => WebContents | null): () => void {
  const onAppCommand = (_event: unknown, command: string) => {
    // Embedded browser side buttons also emit window events. Forward only when the main workspace has focus.
    const contents = page();
    if (window.isDestroyed() || !contents || contents.isDestroyed() || !contents.isFocused()) return;
    if (command === 'browser-backward') contents.send('lair:command', 'session-back');
    else if (command === 'browser-forward') contents.send('lair:command', 'session-forward');
  };
  window.on('app-command', onAppCommand);
  const release = () => {
    window.removeListener('app-command', onAppCommand);
    window.removeListener('closed', release);
  };
  window.once('closed', release);
  return release;
}
