import type { BrowserPrefill, BrowserPrefillResult } from '../shared/cli-bridge.js';
import { targetOfFolder } from './browser-target.js';
import { composerOpen, createSessionFor, focusComposerEnd, promptLocked, syncComposer } from './composer.js';
import { DRAFT_MAX } from './drafts.js';
import { toast } from './modals.js';
import {
  app, clearMultiPanes, drafts, executionBlock, focusedPane, openSession, paneSession, peekPane, refreshSession, sessionPanes,
  scheduleRender, setAttachmentBusy, type Pane,
} from './state.js';

/** Never insert content into another conversation if the user switches panes during selection. */
export async function receiveBrowserPrefill(
  request: BrowserPrefill, live: () => boolean, newPane: () => Pane | null, waitDraft: (id: string) => Promise<boolean>,
): Promise<BrowserPrefillResult | undefined> {
  if (!live()) return;
  const focus = focusedPane();
  const last = focus.terminal ? app.panes.find(pane => pane.id === app.lastChatId) : focus;
  const current = last && !last.showingNew && !last.terminal ? last.sessionId ?? undefined : undefined;
  const usable = (id: string): boolean => sessionPanes().some(item => paneSession(item)?.id === id) || Boolean(app.snapshot?.sessions.some(s => s.id === id && !s.terminal && !s.ending));
  // If a tab references a missing conversation ended or deleted before restart, use the current conversation as for unmarked tabs so older tabs can be shared again.
  const marked = request.op === 'resolve' ? request.target : undefined;
  const target = request.op === 'resolve' ? (marked && usable(marked) ? marked : current) : request.sessionId;
  const shown = target && sessionPanes().find(item => paneSession(item)?.id === target);
  if (target && !usable(target)) return;
  // Stop before opening an empty pane if creation is unavailable. Return a reason only for an unready working folder so the extension can explain. Saving, pending results and storage errors use generic failure with a Lair toast.
  const block = !target ? executionBlock() : '';
  if (block) {
    toast(block, 6000);
    const workspace = app.snapshot?.workspace;
    return workspace && (!workspace.path || workspace.problem || workspace.restartRequired) ? { refused: 'lair_not_ready' } : undefined;
  }
  // New conversations appear in panes before the list. Temporary conversations also retain the current pane settings.
  const pane = !target ? (last?.showingNew && !last.terminal ? last : newPane())
    : request.op === 'append' || (shown && shown === peekPane) ? shown : openSession(target, undefined, 'human');
  if (!pane || pane.terminal) return;
  const id = target ?? (await createSessionFor(pane))?.id;
  if (!id || !await waitDraft(id) || !live()) return;
  const session = paneSession(pane);
  if (session?.id !== id || !composerOpen(session) || promptLocked(pane, session) || app.attachmentBusy.has(id)) return;
  if (request.op === 'resolve') {
    return { sessionId: id, projectKey: targetOfFolder(session.projectPath).key, folder: session.projectPath };
  }
  const draft = drafts.get(id);
  if (!draft || draft.conflict) return;
  const quote = (s: string) => s.replace(/\r\n?/g, '\n').split('\n').map(line => '> ' + line).join('\n');
  const head = quote(request.source);
  const selection = request.selection;
  const inline = selection && selection.length <= 20_000 ? '\n>\n' + quote(selection) : '';
  const length = draft.text.length + head.length + 4;
  if (length > DRAFT_MAX) return;
  const asFile = selection && (!inline || length + inline.length > DRAFT_MAX);
  const attaching = !!(asFile || request.image);
  let undo: string | undefined;
  try {
    if (attaching) {
      setAttachmentBusy(id, true);
      scheduleRender();
      const known = new Set(session.pendingAttachments?.map(file => file.id));
      const name = request.image?.name ?? 'browser-selection.md';
      const added = request.image
        ? await window.lair.browser?.attachImage(id, request.image)
        : await window.lair.attachText(id, name, selection!);
      if (!added) return;
      if ('attachmentIds' in added) undo = added.attachmentIds[0];
      else if (added.session?.id === id) {
        const fresh = added.session.pendingAttachments?.filter(file => !known.has(file.id) && file.name === name);
        if (fresh?.length === 1) undo = fresh[0].id;
      }
    }
    // Preserve text typed while awaiting attachments. Leave focus in the pane the user switched to.
    const before = drafts.get(id);
    if (!before || before.conflict || !live() || drafts.isDeleting(id)) return;
    const text = before.text + (before.text ? '\n\n' : '') + head + (asFile ? '' : inline) + '\n\n';
    if (text.length > DRAFT_MAX) return;
    drafts.edit(id, text);
    undo = undefined;
  } finally {
    if (attaching) {
      try {
        if (undo) await window.lair.request({ kind: 'remove-attachment', sessionId: id, attachmentId: undo });
      } finally {
        setAttachmentBusy(id, false);
        refreshSession(id);
        scheduleRender();
      }
    }
  }
  if (focusedPane() === pane && paneSession(pane)?.id === id) {
    clearMultiPanes();
    syncComposer();
    focusComposerEnd();
  }
  return { appended: true };
}
