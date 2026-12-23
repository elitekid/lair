// Register context menus for Git changed file rows and history commit rows.
// Use changeFileMenuGroups and commitMenuGroups from changes.ts just like the More button. Add only selectors and selection groups here.
// Keep build synchronous and cheap by reading only values stored in a WeakMap during row rendering.
import { registerContextMenu, type MenuContext, type MenuGroup } from './context-menu.js';
import { copyText } from './context-menu-actions.js';
import { changeFileMenuGroups, commitMenuGroups } from './changes.js';
import { t as contextText } from '../shared/i18n/context-menu.js';

/** Put the copy group first when text is selected. */
function withSelection(groups: MenuGroup[] | null, ctx: MenuContext): MenuGroup[] | null {
  if (!groups) return null;
  const text = ctx.selectionText;
  return text ? [[{ label: contextText('contextMenu.selection.copy'), run: () => copyText(text) }], ...groups] : groups;
}

export function wireGitContextMenus(): void {
  // Changes file row, including invocations inside its expanded diff.
  registerContextMenu({
    selector: 'section.changes-review-file',
    longPress: true,
    build: (el, ctx) => withSelection(changeFileMenuGroups(el), ctx),
  });

  // Commit history row shared by the Git panel and sidebar history.
  registerContextMenu({
    selector: '.history-row.is-graph',
    longPress: true,
    build: (el, ctx) => withSelection(commitMenuGroups(el), ctx),
  });
}
