// Shared hit testing and target highlighting for both pane drag operations.
import type { DockEdge, TreeNode } from '../logic/pane-layout-tree.js';
import { edgeAt, paneGridBox } from './pane-move.js';

export type GridSize = { width: number; height: number };
export interface PaneDropHit {
  host: HTMLElement;
  id: string;
  edge: DockEdge | null;
}
/** Pane element. The start screen for a single new conversation also carries the pane ID as a drop target (renderPanes in panes.ts). */
const DROP_HOST = '.pane-host[data-pane-id], .welcome-screen[data-pane-id]';

export class PaneDropCache {
  private tree: TreeNode | null = null;
  private rect: { host: HTMLElement; value: DOMRect } | null = null;
  private fits = new Map<string, boolean>();
  private box: GridSize | null | undefined;

  reset(tree: TreeNode | null = null, box?: GridSize): void {
    this.tree = tree;
    this.box = box;
    this.rect = null;
    this.fits.clear();
  }

  resize(tree: TreeNode | null, box: GridSize): boolean {
    if (this.box && this.box.width === box.width && this.box.height === box.height) return false;
    this.reset(tree, box);
    return true;
  }

  resolve(tree: TreeNode, sourceId: string | null, x: number, y: number,
    fits: (id: string, edge: DockEdge, box: GridSize | null) => boolean): PaneDropHit | null {
    const host = document.elementFromPoint(x, y)?.closest<HTMLElement>(DROP_HOST);
    const id = host?.dataset.paneId;
    if (!host || !id || id === sourceId) return null;
    if (this.tree !== tree) this.reset(tree);
    if (this.rect?.host !== host) this.rect = { host, value: host.getBoundingClientRect() };
    const edge = edgeAt(this.rect.value, x, y);
    if (edge) {
      if (this.box === undefined) this.box = paneGridBox();
      const key = `${id}:${edge}`;
      let allowed = this.fits.get(key);
      if (allowed === undefined) {
        allowed = fits(id, edge, this.box);
        this.fits.set(key, allowed);
      }
      if (!allowed) return null;
    }
    return { host, id, edge };
  }
}

export function clearPaneDropMark(host: HTMLElement): void {
  host.classList.remove('pane-swap-target', 'pane-dock-target');
  delete host.dataset.dockEdge;
  delete host.dataset.swapFrom;
  delete host.dataset.swapTo;
  delete host.dataset.swapHint;
  if (host.dataset.swapRole === 'target') delete host.dataset.swapRole;
}

export function markPaneDropTarget(host: HTMLElement, edge: DockEdge | null, hint: string,
  titles?: { from: string; to: string }): void {
  host.dataset.swapRole = 'target';
  host.dataset.swapHint = hint;
  if (edge) {
    host.classList.add('pane-dock-target');
    host.dataset.dockEdge = edge;
    return;
  }
  host.classList.add('pane-swap-target');
  if (titles) {
    host.dataset.swapFrom = titles.from;
    host.dataset.swapTo = titles.to;
  }
}
