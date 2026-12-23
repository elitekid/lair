import { dockFits, dockNewFits, MAX_LEAVES, type DockEdge } from '../logic/pane-layout-tree.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { clearPaneDropMark, markPaneDropTarget, PaneDropCache } from './pane-drop-target.js';
import { paneGridBox } from './pane-move.js';
import { currentSetId, dropSessionHere, storedDragSource } from './pane-sets.js';
import { dividerPx } from './pane-tree.js';
import { app, dockSessionAt, hasNewChatInput, movePanes, openSession, swapPanes } from './state.js';
import { inputOpen, onInputOpenChange } from './view-only.js';

export const SESSION_DRAG_TYPE = 'application/x-lair-session';
const PREVIEW_PANE_ID = 'session-drop-preview';

type Target = { host: HTMLElement; id: string } & (
  | { action: 'move' | 'split'; edge: DockEdge }
  | { action: 'swap' | 'open' | 'current-set' | 'other-set'; edge: null }
);

interface SessionDrag {
  sessionId: string;
  setId: string;
  sourceId: string | null;
  stored: ReturnType<typeof storedDragSource>;
  terminal: boolean;
  cache: PaneDropCache;
  preview: Target | null;
}

let drag: SessionDrag | null = null;
let overlay: HTMLElement | null = null;
let cleanupTimer: number | undefined;

function sourcePaneId(sessionId: string): string | null {
  return app.panes.find(pane => !pane.showingNew && !pane.terminal && pane.sessionId === sessionId)?.id ?? null;
}

export function startSessionDrag(sessionId: string, terminal: boolean): void {
  endSessionDrag();
  drag = {
    sessionId,
    setId: currentSetId(),
    sourceId: sourcePaneId(sessionId),
    stored: storedDragSource(sessionId),
    terminal,
    cache: new PaneDropCache(),
    preview: null,
  };
  overlay = document.getElementById('sidebar-overlay');
  overlay?.classList.add('is-session-dragging');
}

function clearPreview(st: SessionDrag): void {
  const host = st.preview?.host;
  if (!host) return;
  host.classList.remove('drop-session');
  clearPaneDropMark(host);
  st.preview = null;
}

export function endSessionDrag(): void {
  window.clearTimeout(cleanupTimer);
  cleanupTimer = undefined;
  if (drag) clearPreview(drag);
  drag = null;
  overlay?.classList.remove('is-session-dragging');
  overlay = null;
}

function sameTarget(a: Target | null, b: Target): boolean {
  return a?.host === b.host && a.id === b.id && a.edge === b.edge && a.action === b.action;
}

function displayPreview(st: SessionDrag, target: Target | null): void {
  if (target && sameTarget(st.preview, target)) return;
  clearPreview(st);
  if (!target) return;
  st.preview = target;
  switch (target.action) {
    case 'current-set':
    case 'other-set':
      target.host.classList.add('drop-session');
      break;
    case 'split':
      markPaneDropTarget(target.host, target.edge, panesText('panes.drag.splitHint'));
      break;
    case 'move':
      markPaneDropTarget(target.host, target.edge, panesText('panes.drag.dockHint'));
      break;
    case 'open':
      markPaneDropTarget(target.host, null, panesText('panes.drag.openHint'));
      break;
    case 'swap': {
      const titleOf = (host: HTMLElement | null | undefined) =>
        host?.querySelector('[data-role="pane-title"]')?.textContent?.trim() || panesText('panes.drag.untitled');
      const from = app.panes.find(pane => pane.id === st.sourceId)?.host;
      markPaneDropTarget(target.host, null, panesText('panes.drag.dropHint'), {
        from: titleOf(from),
        to: titleOf(target.host),
      });
      break;
    }
  }
}

function sessionEvent(event: DragEvent): boolean {
  return Boolean(drag && event.dataTransfer?.types.includes(SESSION_DRAG_TYPE));
}

function canDrop(st: SessionDrag): boolean {
  return inputOpen() && !app.backendUnavailable && !app.creating && !st.terminal && currentSetId() === st.setId;
}

function paneTarget(st: SessionDrag, event: DragEvent): Target | null {
  const tree = app.tree;
  if (!tree || app.soloId || app.display.narrow) return null;
  const hit = st.cache.resolve(tree, st.sourceId, event.clientX, event.clientY, (id, edge, box) => {
    if (!box) return false;
    const gap = dividerPx();
    if (st.sourceId) return dockFits(tree, st.sourceId, id, edge, box, gap);
    return app.panes.length < MAX_LEAVES && dockNewFits(tree, id, edge, box, gap, PREVIEW_PANE_ID);
  });
  if (!hit) return null;
  const pane = app.panes.find(candidate => candidate.id === hit.id);
  if (!pane) return null;
  if (hit.edge) return { host: hit.host, id: hit.id, edge: hit.edge, action: st.sourceId ? 'move' : 'split' };
  if (pane.terminal || (st.stored && !pane.showingNew)) return null;
  // Swaps move drafts with panes. Exclude draft panes only when opening anew.
  if (!st.sourceId && pane.showingNew && hasNewChatInput(pane)) return null;
  return { host: hit.host, id: hit.id, edge: null, action: st.sourceId ? 'swap' : 'open' };
}

function commitPane(st: SessionDrag, target: Target): void {
  switch (target.action) {
    case 'move':
      if (st.sourceId) movePanes(st.sourceId, target.id, target.edge);
      break;
    case 'split': {
      const edge = target.edge;
      dropSessionHere(st.sessionId, () => dockSessionAt(target.id, edge, st.sessionId) ? 'opened' : 'kept');
      break;
    }
    case 'swap':
      if (st.sourceId) swapPanes(st.sourceId, target.id);
      break;
    case 'open': {
      const pane = app.panes.find(candidate => candidate.id === target.id);
      if (!pane) return;
      dropSessionHere(st.sessionId, () => {
        const opened = openSession(st.sessionId, pane, 'human');
        return opened === pane && opened.sessionId === st.sessionId ? 'opened' : 'kept';
      });
      break;
    }
  }
}

function wireTarget(root: HTMLElement, resolve: (st: SessionDrag, event: DragEvent) => Target | null,
  commit: (st: SessionDrag, target: Target) => void): () => void {
  const listeners = new AbortController();
  const { signal } = listeners;
  root.addEventListener('dragover', event => {
    const st = drag;
    if (!st || !sessionEvent(event) || !event.dataTransfer) return;
    const target = canDrop(st) ? resolve(st, event) : null;
    if (target) event.preventDefault();
    event.dataTransfer.dropEffect = target ? 'move' : 'none';
    displayPreview(st, target);
  }, { signal });
  root.addEventListener('dragleave', event => {
    const st = drag;
    const host = st?.preview?.host;
    if (st && host && root.contains(host) && !(event.relatedTarget instanceof Node && host.contains(event.relatedTarget))) clearPreview(st);
  }, { signal });
  root.addEventListener('drop', event => {
    const st = drag;
    if (!st || !sessionEvent(event)) return;
    try {
      if (!canDrop(st) || event.dataTransfer?.getData(SESSION_DRAG_TYPE) !== st.sessionId) return;
      const summary = app.snapshot?.sessions.find(item => item.id === st.sessionId);
      if (!summary || summary.terminal || sourcePaneId(st.sessionId) !== st.sourceId) return;
      const stored = storedDragSource(st.sessionId);
      if (stored?.setId !== st.stored?.setId || stored?.paneId !== st.stored?.paneId) return;
      st.cache.reset();
      const target = resolve(st, event);
      if (!target || !sameTarget(st.preview, target)) return;
      if ((target.action === 'swap' || target.action === 'open') && !paneGridBox()) return;
      event.preventDefault();
      commit(st, target);
    } finally {
      endSessionDrag();
    }
  }, { signal });
  return () => {
    listeners.abort();
    if (drag?.preview && root.contains(drag.preview.host)) clearPreview(drag);
  };
}

export function resetSessionDropCache(): void {
  drag?.cache.reset();
}

export function wirePaneSessionDrop(root: HTMLElement): () => void {
  const stopTarget = wireTarget(root, paneTarget, commitPane);
  const stopPermission = onInputOpenChange(open => {
    if (!open && drag) clearPreview(drag);
  });
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  window.addEventListener('dragend', endSessionDrag, capture);
  window.addEventListener('drop', () => {
    if (!drag) return;
    // Clean up after the target checks the final preview.
    window.clearTimeout(cleanupTimer);
    cleanupTimer = window.setTimeout(endSessionDrag, 0);
  }, capture);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') endSessionDrag();
  }, capture);
  window.addEventListener('blur', endSessionDrag, capture);
  const stop = () => {
    listeners.abort();
    stopPermission();
    stopTarget();
    endSessionDrag();
  };
  window.addEventListener('pagehide', event => {
    endSessionDrag();
    if (!event.persisted) stop();
  }, { signal: listeners.signal });
  return stop;
}

export function wireSetSessionDrop(bar: HTMLElement, reordering: (event: DragEvent) => boolean,
  place: (setId: string, sessionId: string) => void): () => void {
  return wireTarget(bar, (st, event) => {
    if (reordering(event) || !(event.target instanceof Element)) return null;
    const host = event.target.closest<HTMLButtonElement>('button.sidebar-pane-set[data-set-id]');
    const id = host?.dataset.setId;
    if (!host || host.disabled || !id || !bar.contains(host)) return null;
    return { host, id, edge: null, action: id === st.setId ? 'current-set' : 'other-set' };
  }, (st, target) => place(target.id, st.sessionId));
}
