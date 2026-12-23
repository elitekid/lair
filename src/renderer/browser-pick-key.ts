// Picker shortcut (Cmd+Shift+C or Ctrl+Shift+C), extracted unchanged from onPickKey in browser-panel.ts to keep that file smaller.
// Listen once per rendering document (main or detached window) only while focus is inside the browser panel.
import { MAC_KEYS } from './mac-keys.js';

/** Show only the device-specific shortcut in the picker tooltip even though both Cmd and Ctrl work. Avoid Cmd on Windows and Linux. */
export const pickKeyLabel = (): string => (MAC_KEYS ? '⌘⇧C' : 'Ctrl+Shift+C');

export interface PickKeyDeps {
  /** Current panel root, absent if no panel */
  root(): HTMLElement | undefined;
  /** Picker button. Ignore the shortcut when missing or disabled. */
  button(): HTMLButtonElement | undefined;
  /** Toggle picking */
  toggle(): void;
}

/** Create a document keydown handler shared by the main document and each detached panel document. */
export function createPickKey(deps: PickKeyDeps): (event: KeyboardEvent) => void {
  return (event: KeyboardEvent) => {
    const root = deps.root();
    if (!root || !(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.key.toLowerCase() !== 'c') return;
    // Each document listens separately. Handle keys only in the rendering document so a key in another window cannot activate
    // the picker through stale focus in an inactive window. Avoid instanceof Node across windows.
    if (event.currentTarget !== root.ownerDocument) return;
    const focused = root.ownerDocument.activeElement;
    if (!focused || !root.contains(focused)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!deps.button()?.disabled) deps.toggle();
  };
}
