/**
 * Bridge between the file tree (files-panel.ts), command handlers and unified library panel (file-library.ts).
 * Register functions on module load and call through this bridge to avoid circular renderer imports across layers.
 */
import type { LibraryTab } from './file-library-tabs.js';

export interface PanelTreeOps {
  mountPanelTree(body: HTMLElement, folder: string): { refresh(): Promise<void>; dispose(): void };
  renameProjectPath(folder: string, relPath: string, opener?: HTMLElement): Promise<boolean>;
  trashProjectPath(folder: string, relPath: string, opener?: HTMLElement): Promise<boolean>;
}

let tree: PanelTreeOps | null = null;
let libraryOpener: ((tab: LibraryTab, opener?: HTMLElement, folder?: string, byUser?: boolean) => void) | null = null;
export let libraryWorkspaceFolder = () => '';
let librarySearch: (() => void) | null = null;

export function setPanelTreeOps(ops: PanelTreeOps): void { tree = ops; }
/** Null until the file tree module loads. */
export function panelTreeOps(): PanelTreeOps | null { return tree; }
/** The library registers tab opening and name filter focus on load. Command handlers use this bridge to avoid circular imports. */
export function setLibraryEntry(open: (tab: LibraryTab, opener?: HTMLElement, folder?: string, byUser?: boolean) => void, search: () => void, folder: () => string): void {
  libraryOpener = open;
  librarySearch = search;
  libraryWorkspaceFolder = folder;
}
/** Open the requested library tab. Project files supply folder for the workspace tab, defaulting to the focused pane. Remember byUser tab choices per session. */
export function openLibraryTab(tab: LibraryTab, opener?: HTMLElement, folder?: string, byUser?: boolean): void { libraryOpener?.(tab, opener, folder, byUser); }
/** Open the library and focus search. */
export function focusLibrarySearch(): void { librarySearch?.(); }
