// The backend applies these pure functions to every saved set, including hidden sets, to close panes for deleted chats.
// As in the UI, redistribute remaining panes in automatic layouts and leave empty slots in custom layouts. Always keep a sole pane empty.
// Use shared layout tree operations and leave unreadable saved trees untouched.

import { autoPaneTree, leaves, removeLeaf, siblingFirstLeaf, type TreeNode } from './pane-layout-tree.js';

export function isPaneNode(value: unknown): value is TreeNode {
  const item = value as { type?: unknown; paneId?: unknown; a?: unknown; b?: unknown } | null;
  if (!item || typeof item !== 'object') return false;
  return item.type === 'leaf' ? typeof item.paneId === 'string' : item.type === 'split' && isPaneNode(item.a) && isPaneNode(item.b);
}

/** Use terminal.sessionId for engine terminals, no ID for shell terminals and sessionId for other panes. */
export function paneSession(pane: { sessionId?: unknown; terminal?: unknown }): string | null {
  if (pane.terminal) { const id = (pane.terminal as { sessionId?: unknown }).sessionId; return typeof id === 'string' ? id : null; }
  return typeof pane.sessionId === 'string' ? pane.sessionId : null;
}

/** List chat IDs using paneSession, or return an empty list for unreadable layouts. UI sync uses this to detect panes closed by chat deletion. */
export function layoutSessions(layout: unknown): string[] {
  const panes = (layout as { panes?: unknown } | null)?.panes;
  if (!panes || typeof panes !== 'object') return [];
  return Object.values(panes as Record<string, { sessionId?: unknown; terminal?: unknown } | null>).flatMap(pane => {
    const id = pane && typeof pane === 'object' ? paneSession(pane) : null;
    return id === null ? [] : [id];
  });
}

/** Collect chats in open sets except the incoming set. UI assignment and storage transactions share this membership rule. */
export function otherSetSessions(sets: Iterable<{ id: string; layout: object }>, targetId: string): Set<string> {
  const ids = new Set<string>();
  for (const set of sets) {
    if (set.id === targetId) continue;
    for (const id of layoutSessions(set.layout)) ids.add(id);
  }
  return ids;
}

/**
 * Return a new layout closing all panes for which gone(chat ID) is true, including engine terminals but excluding shell terminals.
 * Return null for unchanged or unreadable layouts. Leave the last pane empty.
 */
export function pruneLayout(layout: unknown, gone: (sessionId: string) => boolean, manual = false): object | null {
  const base = layout as { tree?: unknown; panes?: unknown; focusedPaneId?: unknown } | null;
  if (!base || typeof base !== 'object' || !isPaneNode(base.tree) || !base.panes || typeof base.panes !== 'object') return null;
  let tree: TreeNode = base.tree;
  const panes: Record<string, { sessionId?: unknown; terminal?: unknown }> = { ...(base.panes as Record<string, { sessionId?: unknown; terminal?: unknown }>) };
  let focused = base.focusedPaneId;
  let changed = false;
  for (const paneId of leaves(base.tree)) {
    const pane = panes[paneId];
    const id = pane ? paneSession(pane) : null;
    if (!pane || id === null || !gone(id)) continue;
    changed = true;
    if (manual || tree.type === 'leaf') { const { terminal: _terminal, ...rest } = pane; panes[paneId] = { ...rest, sessionId: null }; continue; }
    const nextFocus = focused === paneId ? siblingFirstLeaf(tree, paneId) : null;
    tree = removeLeaf(tree, paneId);
    delete panes[paneId];
    if (focused === paneId) focused = nextFocus ?? leaves(tree)[0];
  }
  if (changed && !manual) tree = autoPaneTree(leaves(tree));
  return changed ? { ...(base as object), tree, panes, focusedPaneId: focused } : null;
}
