// AI handlers for image-viewer-open, image-viewer-state and image-viewer-control in src/shared/screen-ai-commands.ts.
// Use image-viewer.ts controls and state just like user buttons. Validate arguments, locate targets and wait for dialogs here.
import type { SessionImageItem } from '../shared/contracts.js';
import type { ScreenCommandResult } from '../shared/app-action-wire.js';
import { t } from '../shared/i18n/app-actions.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { hasBoardImage, openBoardImage } from './board-panel.js';
import { conversationItems, findConversationImage, imageDisplayUrl, openConversationImage, openViewer } from './image-gallery.js';
import { viewerControl as controlViewer, viewerSnapshot, type ViewerControlAction } from './image-viewer.js';
import { joinFolder } from './panels/viewer.js';
import { done, fail, invalid, noTarget, num, shown, reasonArgs, str, type Handler, st } from './screen-ai-result.js';
import { app, paneSession, type Pane } from './state.js';

const ACTIONS: readonly ViewerControlAction[] = SCREEN_AI_COMMANDS['image-viewer-control'].args.action.values;

/** Normalize workspace-relative paths with forward slashes. Reject absolute paths, drive letters, parent traversal and blank input with null. Shared by open-file and image-viewer-open(path). */
export function relativePath(raw: string): string | null {
  const text = raw.replace(/\\/g, '/');
  if (!text.trim() || text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.includes('\0')) return null;
  const parts = text.split('/');
  if (parts.some(part => !part.trim() || part === '..')) return null;
  const kept = parts.filter(part => part !== '.');
  return kept.length ? kept.join('/') : null;
}

/** Return exists only for regular workspace files without symlink escapes. Propagate exceptions unchanged. */
export async function existingProjectFiles(folder: string, rels: string[]): Promise<string[]> {
  return (await window.lair.projectFiles({ kind: 'exists', folder, paths: rels })).existing ?? [];
}

/** Restore focus on close to the element focused at opening or body if absent. */
const currentOpener = (): HTMLElement => (document.activeElement instanceof HTMLElement ? document.activeElement : document.body);

let pendingImage: MutationObserver | undefined;
export function cancelPendingImage(): void {
  pendingImage?.disconnect();
  pendingImage = undefined;
}

/** Open after the shared confirmation dialog disappears. Wait for any replacement dialogs to close too. */
function openAfterConfirmation(open: () => ScreenCommandResult): ScreenCommandResult {
  cancelPendingImage();
  const confirming = () => document.body.querySelector(':scope > .modal-overlay[data-confirm]');
  if (!confirming()) return open();
  const observer = new MutationObserver(() => {
    if (confirming()) return;
    queueMicrotask(() => {
      // The recipient may immediately open another confirmation dialog.
      if (pendingImage !== observer || confirming()) return;
      cancelPendingImage();
      open();
    });
  });
  observer.observe(document.body, { childList: true });
  pendingImage = observer;
  return { ok: true, status: 'started', data: { deferred: true } };
}

export const imageViewerOpen: Handler = async (args, pane) => {
  const key = str(args, 'key');
  const path = str(args, 'path');
  const cardId = str(args, 'cardId');
  if ([key, path, cardId].filter(value => value !== undefined).length !== 1) return invalid('key, path, cardId');
  if (key !== undefined && !key) return invalid('key');
  if (cardId !== undefined && !cardId) return invalid('cardId');

  if (cardId !== undefined) {
    if (!hasBoardImage(cardId)) return fail('failed', st('appActions.screen.boardCardMissing'));
    return openAfterConfirmation(() => openBoardImage(cardId, currentOpener(), true) ? opened() : fail('failed', st('appActions.screen.boardCardMissing')));
  }

  if (!pane) return noTarget();
  if (pane.terminal) return fail('failed', st('appActions.screen.noChatPane'));
  const session = paneSession(pane);
  const sessionId = session?.id;
  const folder = session?.projectPath;
  if (!sessionId) return noTarget();

  if (key !== undefined) {
    let images: SessionImageItem[];
    try { images = await window.lair.request({ kind: 'session-images', sessionId, key }); }
    catch (reason) { return fail('failed', st('appActions.screen.openFailed', reasonArgs(reason, 120))); }
    const target = recheck(pane, sessionId, folder);
    if (target) return target;
    if (!findConversationImage(images, key)) {
      return fail('failed', st('appActions.screen.imageMissing'));
    }
    return openAfterConfirmation(() => {
      const blocked = recheck(pane, sessionId, folder);
      if (blocked) return blocked;
      const opener = currentOpener();
      const found = conversationItems(images, sessionId, key, opener);
      if (!found) return fail('failed', st('appActions.screen.imageMissing'));
      openViewer({ items: found.items, index: found.index, opener, sessionId });
      return opened();
    });
  }

  const rel = relativePath(path ?? '');
  if (!rel) return fail('failed', st('appActions.screen.pathInvalid'));
  if (!folder) return fail('failed', st('appActions.screen.noFolder'));
  let url: string | null;
  let name: string;
  let abs: string;
  try {
    const existing = await existingProjectFiles(folder, [rel]);
    if (!existing.length) return fail('failed', st('appActions.screen.fileMissing'));
    abs = joinFolder(folder, existing[0]);
    const file = await window.lair.previewFile({ workspacePath: abs });
    // Preview returns unsupported above 20 MiB. Use the key to report display failure without misclassifying the image.
    if (file.kind === 'unsupported' && file.noticeI18n?.key === 'wireWork.preview.imageTooBig') return fail('failed', st('appActions.screen.imageUnavailable'));
    if (file.kind !== 'image') return fail('failed', st('appActions.screen.notImage'));
    url = imageDisplayUrl(file);
    name = file.name;
  } catch (reason) { return fail('failed', st('appActions.screen.openFailed', reasonArgs(reason, 120))); }
  if (!url) return fail('failed', st('appActions.screen.imageUnavailable'));
  const target = recheck(pane, sessionId, folder);
  if (target) return target;
  const loaded = url;
  return openAfterConfirmation(() => {
    const blocked = recheck(pane, sessionId, folder);
    if (blocked) return blocked;
    // Reuse the fetched URL for the first item's load.
    openConversationImage(sessionId, { workspacePath: abs }, currentOpener(), { label: name, canSave: true, loaded });
    return opened();
  });
};

/** Check whether target pane, session or folder changed while reading. */
function recheck(pane: Pane, sessionId: string, folder: string | undefined) {
  const after = paneSession(pane);
  if (!app.panes.includes(pane) || pane.terminal || !after || after.id !== sessionId || after.projectPath !== folder) return noTarget();
  return null;
}

/** Window ID, index and total immediately after opening. */
function opened() {
  const now = viewerSnapshot();
  if (!now) return fail('failed', st('appActions.screen.readFailed'));
  return done({ viewerId: now.viewerId, index: now.index, total: now.total });
}

export const imageViewerState: Handler = async () => {
  const now = viewerSnapshot();
  if (!now) return done({ open: false });
  return done({ open: true, ...now, key: shown(now.key, 300), label: shown(now.label, 120) });
};

export const imageViewerControl: Handler = async args => {
  const viewerId = num(args, 'viewerId');
  const action = str(args, 'action');
  if (viewerId === undefined || !Number.isInteger(viewerId)) return invalid('viewerId');
  if (!action || !ACTIONS.includes(action as ViewerControlAction)) return invalid('action', ACTIONS);
  const outcome = controlViewer(viewerId, action as ViewerControlAction);
  if (outcome.kind === 'none') return fail('failed', st('appActions.screen.viewerNone'));
  if (outcome.kind === 'other') return fail('failed', st('appActions.screen.viewerChanged'));
  if (outcome.kind === 'edge') return fail('failed', st('appActions.screen.viewerEdge'));
  if (outcome.kind === 'not-loaded') return fail('failed', st('appActions.screen.viewerNotLoaded'));
  if (outcome.kind === 'closed') return done({ open: false });
  return done({ index: outcome.index, total: outcome.total, zoom: outcome.zoom, changed: outcome.changed });
};
