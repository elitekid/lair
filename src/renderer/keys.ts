// Shortcut labels follow Mac menu order (⌃⌥⇧⌘) and use Ctrl on Windows.
// Read commands from effective defaults and overrides in src/renderer/keybindings.ts. List only unregistered keys like editor save and quote here.
// Resolve effective bindings on each read. Renderers must redraw on changes.
import type { CommandId } from '../shared/commands.js';
import { keyLabel } from './keybindings.js';

import { MAC_KEYS } from './mac-keys.js';
export { MAC_KEYS };

export const keyOf = (id: CommandId): string => keyLabel(id);

export const KEYS = {
  get newChat() { return keyOf('new-chat'); },
  get files() { return keyOf('file-library'); },
  get attention() { return keyOf('attention'); },
  get nextAttention() { return keyOf('next-attention'); },
  get split() { return keyOf('split'); },
  get settings() { return keyOf('settings'); },
  get closeTab() { return keyOf('close-tab'); },
  get terminal() { return keyOf('terminal'); },
  get nextWorkspace() { return keyOf('workspace-next'); },
  get previousWorkspace() { return keyOf('workspace-previous'); },
  get quickOpen() { return keyOf('quick-open'); },
  get searchFiles() { return keyOf('search-files'); },
  // Unregistered editor-only keys target the editor directly.
  save: !MAC_KEYS ? 'Ctrl+S' : '⌘S', quote: !MAC_KEYS ? 'Ctrl+L' : '⌘L',
};
