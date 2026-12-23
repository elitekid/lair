// Register context menus for the file tree, library and work materials.
// Register each view with context-menu.ts. Views build items using existing button and menu actions.
// Keep build synchronous and cheap. Resolve one row without IPC, disk access or list scans. Defer costly work to run.
import { registerContextMenu } from './context-menu.js';
import { favoriteRowMenuGroups } from './file-favorites.js';
import { libraryMenuGroups } from './file-library.js';
import { primeEditors } from './file-menu.js';
import { treeMenuGroups } from './files-panel.js';
import { materialMenuGroups } from './work-materials.js';

export function wireFileContextMenus(): void {
  // Start fetching installed editors once at startup for the shared Open With submenu. Build reads only the cache.
  primeEditors();

  // File tree rows shared by sidebar projects and the right file tab.
  registerContextMenu({
    selector: '.files-row-main[data-path]',
    longPress: true,
    build: el => treeMenuGroups(el),
  });

  // Empty tree space for creating files and folders at project root.
  registerContextMenu({
    selector: 'ul.files-tree',
    build: el => treeMenuGroups(el),
  });

  // Work material cards come before library registration because list rows also carry fl-row.
  registerContextMenu({
    selector: '.wm-card[data-key]',
    longPress: true,
    build: el => materialMenuGroups(el),
  });

  // Library favorites lack data-kind, avoiding overlap with the registration below.
  registerContextMenu({
    selector: '#file-library-panel .fl-favtab-body .fl-row[data-fav]',
    longPress: true,
    build: el => favoriteRowMenuGroups(el),
  });

  // Library rows and cards for conversation files, working folder files and folder view entries.
  registerContextMenu({
    selector: '.fl-row[data-kind]:not(.wm-card), .fl-card-v2[data-kind]:not(.wm-card)',
    longPress: true,
    build: el => libraryMenuGroups(el),
  });
}
