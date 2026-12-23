import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { HumanBasis } from './page-menu';

// Handle tab webContents before-input-event with injected fields and functions independent of tab and window types.

/** Tab fields accessed by this module. */
export interface PageKeysTab {
  dispatching: number;
  doc: number;
  typedDoc: number | null;
  humanGen: number;
  remoteLease: unknown;
  humanRight: HumanBasis | null;
  info: { id: string };
}

export interface PageKeysDeps<T extends PageKeysTab> {
  pageShortcut(tab: T, event: { preventDefault(): void }, input: Electron.Input): boolean;
  send(channel: IpcEventChannel, payload: unknown): void;
}

/** Toggle picking with Cmd/Ctrl+Shift+C while the page has focus because the main window cannot receive these keys. */
export function createPageKeys<T extends PageKeysTab>(deps: PageKeysDeps<T>): (tab: T, event: { preventDefault(): void }, input: Electron.Input) => void {
  const { pageShortcut, send } = deps;
  return (tab, event, input) => {
    if (tab.dispatching > 0 || input.type !== 'keyDown') return;
    tab.typedDoc = tab.doc; // Manual typing prevents automatic suspension for this document.
    // Menu key or Shift+F10 indicates a manual context menu. Ignore during remote leases.
    if (!tab.remoteLease && (input.key === 'ContextMenu' || (input.key === 'F10' && input.shift))) tab.humanRight = { kind: 'key', doc: tab.doc, humanGen: tab.humanGen, at: Date.now() };
    if (pageShortcut(tab, event, input)) return;
    if (!input.shift || input.alt || !(input.meta || input.control)) return;
    const key = input.key.toLowerCase();
    if (key === 'c') {
      event.preventDefault();
      send('lair:browser-pick-toggle', tab.info.id);
    } else if (key === 't') {
      // Focused pages bypass main window shortcuts. Notify the UI to reuse panel logic for reopening closed tabs, including blocking and selection checks.
      event.preventDefault();
      send('lair:browser-reopen-shortcut', tab.info.id);
    }
  };
}
