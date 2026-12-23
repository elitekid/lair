// Browser view occlusion checks from browser-panel.ts take the rendering document as input.
import type { PreviewTab } from '../shared/contracts.js';

/**
 * App overlays drawn over the view, using actual classes from app CSS and TypeScript.
 * Modals include modal-overlay (modals.ts, changes.ts, github-issues.ts, host-folder.ts), rename-modal-overlay and session-clear-modal-overlay (lair/css/04), folder-picker-overlay and quick-open-overlay (files-panel.ts).
 * Popovers and menus include skills-popover (model, status, worktree and @ pickers), lair-new-menu (+ menu, terminal output, file tree and status menu), changes-editor-menu, lair-remote-popover and lair-remote-block.
 * Also include toast (.show), lightbox, pane-swap-ghost and pane-snap-guide during drags, and drop-overlay (.active) for files.
 * Exclude question and approval cards because they remain in chat flow without fixed positioning and cannot overlap the right panel.
 */
const OVERLAYS = [
  'dialog[open]', '[role="dialog"]', '[role="menu"]', '.lair-ctx-host[data-open]', '[role="listbox"]', '.browser-suggest',
  '.modal-overlay', '.rename-modal-overlay', '.session-clear-modal-overlay', '.folder-picker-overlay', '.quick-open-overlay',
  '.skills-popover:not(.hidden)', '.lair-new-menu', '.changes-editor-menu', '.lair-remote-popover', '.lair-remote-block',
  '.toast.show', '.lightbox', '.pane-swap-ghost', '.pane-snap-guide', '.drop-overlay.active', '.lair-width-drag-veil', '.boot-veil',
].join(', ');
/** Full-screen replacements like settings and start take users elsewhere. Hide the view instead of covering it. */
const FULL_VIEWS = '.settings-view, .start-view';

function visibleRect(element: Element): DOMRect | null {
  const rect = element.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return null;
  const style = (element.ownerDocument.defaultView ?? window).getComputedStyle(element);
  return style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0 ? null : rect;
}

/** Check rendered size and visibility regardless of hidden attributes or classes. Settings and start are absent in detached windows because checks use the rendering document. */
export function fullViewShown(doc: Document): boolean {
  return Array.from(doc.querySelectorAll(FULL_VIEWS)).some(element => visibleRect(element) !== null);
}

/** Does an app overlay overlap the browser stage by more than 1px on both axes? */
export function covered(doc: Document, stage: DOMRect): boolean {
  for (const element of Array.from(doc.querySelectorAll(OVERLAYS))) {
    const rect = visibleRect(element);
    if (!rect) continue;
    if (Math.min(rect.right, stage.right) - Math.max(rect.left, stage.left) > 1 && Math.min(rect.bottom, stage.bottom) - Math.max(rect.top, stage.top) > 1) return true;
  }
  return false;
}

/** Inset the native view this many CSS pixels on all sides to expose the 3px interaction border. Capture the cover image at the same bounds. */
export const VIEW_INSET = 3;

/** Send identical bounds while covered. Moving or resizing the pane alone does not recapture the cover. */
export function stagePlacement(doc: Document, rect: DOMRect, tab: Pick<PreviewTab, 'id' | 'width'>, gen: number | undefined, scale: number) {
  // Always apply VIEW_INSET. Coordinates use the rendering document's CSS pixels. Desktop applies only that window's zoom factor.
  const bounds = {
    x: rect.x + VIEW_INSET,
    y: rect.y + VIEW_INSET,
    width: Math.max(1, rect.width - VIEW_INSET * 2),
    height: Math.max(1, rect.height - VIEW_INSET * 2),
    covered: covered(doc, rect),
  };
  const key = `${gen ?? ''}|${scale}|${tab.id}`;
  const layout = `${key}|${bounds.x}|${bounds.y}|${bounds.width}|${bounds.height}`;
  const cover = bounds.covered ? `${key}|${tab.width ?? ''}` : null;
  return { bounds, layout, cover };
}
