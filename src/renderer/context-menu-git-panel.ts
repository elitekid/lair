// Register Git panel context menus for branch rows and remote card URLs.
// git-panel.ts builds items via branchMenuGroups and remoteMenuGroups using only cached row values. Handle registration and selection groups here.
import { registerContextMenu, type MenuGroup } from './context-menu.js';
import { copyText } from './context-menu-actions.js';
import { branchMenuGroups, remoteMenuGroups } from './git-panel.js';
import { t as contextText } from '../shared/i18n/context-menu.js';

/** Prepend a copy selection group when text is selected. */
function withSelection(groups: MenuGroup[] | null, selection: string): MenuGroup[] | null {
  if (!groups) return null;
  if (!selection) return groups;
  return [[{ label: contextText('contextMenu.selection.copy'), run: () => copyText(selection) }], ...groups];
}

export function wireGitPanelContextMenus(): void {
  registerContextMenu({
    selector: '.git-branch-row',
    longPress: true,
    build: (el, ctx) => withSelection(branchMenuGroups(el), ctx.selectionText),
  });
  // Remote card URL row with text and copy button. Exclude push targets containing only .git-url-text because they are not addresses.
  registerContextMenu({
    selector: '.git-card .git-url',
    longPress: true,
    build: (el, ctx) => withSelection(remoteMenuGroups(el), ctx.selectionText),
  });
}
