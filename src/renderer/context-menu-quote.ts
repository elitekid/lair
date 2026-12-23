// Append mouse-selected text anywhere in the app to the draft via the context menu without sending.
// context-menu.ts openFromEvent appends this group to registered menus. For missing or empty menus show only this group with Copy.
// Fix the target at menu opening. Use the selection's pane or the focused pane for outside selections such as panels. Build synchronously from pane state only.
import { registerContextMenu, setSelectionExtra, type MenuContext, type MenuGroup } from './context-menu.js';
import { copySelectionItem, draftTargetFor, focusedDraftTarget, quoteSelectionItem } from './context-menu-actions.js';
import { app } from './state.js';

function quoteGroup(ctx: MenuContext): MenuGroup {
  const paneId = ctx.target.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
  const pane = paneId ? app.panes.find(item => item.id === paneId) : undefined;
  const chat = pane ? draftTargetFor(pane) : focusedDraftTarget();
  return [quoteSelectionItem(chat, ctx.selectionText)];
}

export function wireQuoteContextMenu(): void {
  // Offer Copy and append for selections without other registrations. Return null without selection to preserve default behavior.
  registerContextMenu({ selector: 'body', selectionFallback: true, build: () => null });
  setSelectionExtra((ctx, hasMenu) => hasMenu
    ? [quoteGroup(ctx)]
    : [[copySelectionItem(ctx.selectionText)], quoteGroup(ctx)]);
}
