// The project folder grouping dialog shows a primary folder row and additional folder list.
// Send additions and removals immediately via set-project-folders without a Save button. modals.ts handles background blocking, Tab cycling and focus restoration.
// Count conversations only while open, recounting once per change to the snapshot conversation array.
import { PROJECT_FOLDER_LIMIT, type Project } from '../shared/contracts.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { closeContextMenuIn } from './context-menu.js';
import { confirmBroadFolder, retryOnBroadRefusal } from './broad-folder-confirm.js';
import { chooseKnownFolder } from './project-folder-picker.js';
import { dismissModal, isTopModal, onModalDismiss, openModal } from './modals.js';
import { app, onStateAccepted, refreshAllAndWait } from './state.js';
import { messageOf, node } from './util.js';

const OVERLAY = '.modal-overlay[data-project-folders]';

/** Cancel an existing instance before opening the dialog. Skip unregistered projects. */
export function openProjectFolders(projectId: string): void {
  const find = (): Project | undefined => app.snapshot?.projects.find(item => item.id === projectId);
  if (!find()) return;
  dismissModal(OVERLAY);
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.projectFolders = '';
  const modal = node('div', 'modal lair-folders');
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true');
  const title = node('div', 'modal-title');
  const primaryLabel = node('div', 'lair-folders-label', sidebarText('sidebar.folders.primary'));
  const primaryPath = node('span', 'lair-folders-path');
  const primaryRow = node('div', 'lair-folders-row');
  primaryRow.append(primaryPath, node('span', 'lair-folders-tag', sidebarText('sidebar.folders.primaryTag')));
  const primaryNote = node('div', 'lair-folders-sub', sidebarText('sidebar.folders.primaryNote'));
  const extraLabel = node('div', 'lair-folders-label', sidebarText('sidebar.folders.extra'));
  const list = node('div', 'lair-folders-list');
  const add = node('button', 'btn btn-ghost lair-folders-add', sidebarText('sidebar.folders.add')); add.type = 'button';
  const note = node('div', 'modal-body lair-folders-note');
  const problem = node('p', 'rename-modal-note'); problem.setAttribute('role', 'alert'); problem.hidden = true;
  const addRow = node('div', 'lair-folders-addrow');
  addRow.append(add);
  const buttons = node('div', 'modal-buttons');
  const closeButton = node('button', 'btn btn-ghost modal-cancel', sidebarText('sidebar.folders.close')); closeButton.type = 'button';
  buttons.append(closeButton);
  modal.append(title, primaryLabel, primaryRow, primaryNote, extraLabel, list, addRow, note, problem, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, closeButton);

  let busy = false;
  let failure = '';
  let renderedKey = '';
  let countedSessions: unknown = null;
  let chats = 0;
  let closed = false;
  const extraPaths = (): string[] => (find()?.folders ?? []).map(folder => folder.path);

  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
  };

  /** Redraw only on changes to project folders, name, primary folder, conversation count, busy state or error. */
  const render = () => {
    if (closed) return;
    const project = find();
    // Close the dialog if the project was unregistered.
    if (!project) { close(); return; }
    const sessions = app.snapshot?.sessions;
    if (sessions !== countedSessions) {
      countedSessions = sessions;
      chats = sessions ? sessions.filter(item => item.projectId === projectId).length : 0;
    }
    const folders = extraPaths();
    const key = JSON.stringify([project.name, project.path, folders, chats, busy, failure]);
    if (key === renderedKey) return;
    renderedKey = key;
    title.textContent = sidebarText('sidebar.folders.title', { name: project.name });
    primaryPath.textContent = project.path;
    primaryPath.title = project.path;
    // Close row menus before redraw removes their targets.
    closeContextMenuIn(list);
    list.replaceChildren(...(folders.length ? folders.map(path => {
      const row = node('div', 'lair-folders-row');
      row.dataset.folderPath = path;
      const text = node('span', 'lair-folders-path', path);
      text.title = path;
      const remove = node('button', 'btn btn-ghost btn-sm', sidebarText('sidebar.folders.remove')); remove.type = 'button';
      remove.disabled = busy;
      remove.addEventListener('click', () => { void apply(extraPaths().filter(item => item !== path)); });
      row.append(text, remove);
      return row;
    }) : [node('div', 'lair-folders-sub', sidebarText('sidebar.folders.none'))]));
    const full = folders.length >= PROJECT_FOLDER_LIMIT;
    add.disabled = busy || full;
    add.title = full ? sidebarText('sidebar.folders.limit', { n: PROJECT_FOLDER_LIMIT }) : '';
    note.textContent = sidebarText('sidebar.folders.note', { n: chats });
    problem.textContent = failure;
    problem.hidden = !failure;
  };

  /** Send the entire updated additional folder list. Block resubmission while busy and show rejection errors inline. */
  const apply = async (next: string[], broadPath?: string) => {
    if (busy) return;
    busy = true; failure = ''; render();
    const send = (broad: boolean) => window.lair.request({ kind: 'set-project-folders', projectId, folders: next, ...(broad ? { broad: true } : {}) });
    try {
      await send(Boolean(broadPath)).catch(reason => {
        // If the renderer missed a broad scope, confirm the newly added folder once and resend.
        const added = broadPath ?? next.find(path => !extraPaths().includes(path));
        if (!added) throw reason;
        return retryOnBroadRefusal(reason, added, { purpose: 'bundle', chats }, () => send(true));
      });
    }
    catch (reason) { failure = messageOf(reason); }
    finally {
      try { await refreshAllAndWait(); } finally {
        busy = false; render();
        // Restore focus to Close if redraw removed the clicked button and focus fell back to the document.
        if (!closed && (!document.activeElement || document.activeElement === document.body)) closeButton.focus();
      }
    }
  };

  const addFolder = async () => {
    if (busy || extraPaths().length >= PROJECT_FOLDER_LIMIT) return;
    busy = true; failure = ''; render();
    let chosen: string | null = null;
    try { chosen = (await chooseKnownFolder('project', { bundleFor: projectId }))?.path ?? null; }
    catch (reason) { failure = sidebarText('sidebar.projects.pickFailed', { reason: messageOf(reason) }); }
    busy = false;
    if (closed) return;
    if (!chosen || extraPaths().includes(chosen)) { render(); return; }
    // Confirm broad scope once. Stop on refusal.
    const scope = await confirmBroadFolder(chosen, { purpose: 'bundle', chats });
    if (closed) return;
    if (scope === 'no') { render(); return; }
    await apply([...extraPaths(), chosen], scope === 'yes' ? chosen : undefined);
  };

  const unsubscribe = onStateAccepted(render);
  const onKey = (event: KeyboardEvent) => { if (event.isComposing || event.keyCode === 229) return; if (isTopModal(overlay) && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  add.addEventListener('click', () => { void addFolder(); });
  closeButton.addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  onModalDismiss(overlay, close);
  render();
}
