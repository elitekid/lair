// At startup, ask once whether to remove chat folders registered as projects from the list.
// Compute candidates in one backend request. Removal only unregisters projects, leaving folders, files and chats intact.
// Remember retained entries on this device to avoid asking again. Remote and web windows ask only on connections supporting temporary views and store choices
// under a key per connected computer. Keep the local window key unchanged.
import type { ChatFolderProjectCandidate } from '../shared/contracts.js';
import { onHostFeaturesChange } from './host-features.js';
import { MODALS, dismissModal, isTopModal, onModalDismiss, openModal, toast } from './modals.js';
import { remoteTempOpen } from './remote-secrets.js';
import { app, refreshAllAndWait } from './state.js';
import { hostScoped } from './storage-scope.js';
import { onInputOpenChange } from './view-only.js';
import { messageOf, node } from './util.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';

const KEPT_KEY = 'lair-chat-folder-projects-kept';
let waitingOpen = false;

function keptStore(): Set<string> {
  try {
    const value = JSON.parse(localStorage.getItem(hostScoped(KEPT_KEY)) || '[]') as unknown;
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  } catch { return new Set(); }
}

function keep(candidates: ChatFolderProjectCandidate[]): void {
  const kept = keptStore();
  for (const item of candidates) kept.add(item.path);
  try { localStorage.setItem(hostScoped(KEPT_KEY), JSON.stringify([...kept].slice(-200))); } catch { /* Ask again next time if saving fails. */ }
}

/** Call once after startup. Show nothing if no candidates remain after applying saved choices. */
export async function askChatFolderProjects(): Promise<void> {
  if (app.backendUnavailable || app.restarting) return;
  if (!remoteTempOpen()) {
    // Remote permissions and capabilities arrive late. Retry once if access opens then. Never prompt if it stays closed for read-only or older clients.
    if (window.lair.remote.mode === 'remote' && !waitingOpen) {
      waitingOpen = true;
      const retry = () => { if (!remoteTempOpen()) return; offFeatures(); offInput(); void askChatFolderProjects(); };
      const offFeatures = onHostFeaturesChange(retry);
      const offInput = onInputOpenChange(retry);
    }
    return;
  }
  let candidates: ChatFolderProjectCandidate[];
  try { candidates = (await window.lair.request({ kind: 'list-chat-folder-projects' })).candidates; }
  catch { return; }
  const kept = keptStore();
  candidates = candidates.filter(item => !kept.has(item.path));
  if (!candidates.length) return;
  if (document.querySelector(MODALS)) return;
  showWindow(candidates);
}

function showWindow(candidates: ChatFolderProjectCandidate[]): void {
  dismissModal('.modal-overlay[data-chat-folder-projects]');
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.chatFolderProjects = '';
  const modal = node('div', 'modal lair-imported-folders');
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', sidebarText('sidebar.folderProjects.aria'));
  const title = node('div', 'modal-title', sidebarText('sidebar.folderProjects.title'));
  const intro = node('div', 'modal-body', sidebarText('sidebar.folderProjects.intro'));
  const list = node('div', 'lair-imported-folders-list');
  const boxes = new Map<string, HTMLInputElement>();
  const lines = new Map<string, HTMLElement>();
  // Remove successes from candidates and checked items so retries after partial failure process only remaining entries.
  const pending = [...candidates];
  for (const item of candidates) {
    const line = node('label', 'lair-imported-folders-row');
    const box = node('input'); box.type = 'checkbox'; box.checked = true;
    boxes.set(item.projectId, box);
    const name = node('div', 'lair-imported-folders-name'); name.append(box, sidebarText('sidebar.folderProjects.row', { name: item.name, folder: item.folderName }));
    line.append(name, node('div', 'sp-desc', item.path));
    lines.set(item.projectId, line);
    list.append(line);
  }
  const note = node('div', 'sp-desc'); note.setAttribute('role', 'alert');
  const buttons = node('div', 'modal-buttons');
  const later = node('button', 'btn btn-ghost modal-cancel', sidebarText('sidebar.folderProjects.keep')); later.type = 'button';
  const remove = node('button', 'btn btn-primary modal-confirm', sidebarText('sidebar.folderProjects.remove')); remove.type = 'button';
  buttons.append(later, remove);
  modal.append(title, intro, list, note, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, remove);
  let finished = false;
  let busy = false;
  const close = () => {
    if (finished) return;
    finished = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
  };
  // Dismissing via Esc or outside click saves nothing, so ask again next startup.
  const onKey = (event: KeyboardEvent) => { if (isTopModal(overlay) && event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('click', event => { if (event.target === overlay && !busy) close(); });
  onModalDismiss(overlay, close);
  const refresh = () => { remove.disabled = busy || ![...boxes.values()].some(box => box.checked); };
  for (const box of boxes.values()) box.addEventListener('change', refresh);
  refresh();
  later.addEventListener('click', () => { if (busy) return; keep(pending); close(); });
  remove.addEventListener('click', () => {
    if (busy) return;
    busy = true; remove.disabled = true; remove.textContent = sidebarText('sidebar.folderProjects.removing');
    void (async () => {
      let failed = '';
      let removed = 0;
      for (const item of [...pending]) {
        if (!boxes.get(item.projectId)!.checked) continue;
        let done = false;
        try { await window.lair.request({ kind: 'remove-project', projectId: item.projectId }); done = true; }
        catch (reason) {
          // Count missing projects as already unregistered. Check the latest list instead of relying on error text.
          await refreshAllAndWait();
          if (!app.snapshot?.projects.some(project => project.id === item.projectId)) done = true;
          else { failed = messageOf(reason); break; }
        }
        if (done) {
          removed++;
          pending.splice(pending.indexOf(item), 1);
          boxes.delete(item.projectId);
          lines.get(item.projectId)?.remove();
          lines.delete(item.projectId);
        }
      }
      // Remember unchecked entries as retained.
      keep(pending.filter(item => !boxes.get(item.projectId)!.checked));
      await refreshAllAndWait();
      busy = false;
      if (failed) { remove.textContent = sidebarText('sidebar.folderProjects.remove'); refresh(); note.textContent = sidebarText('sidebar.folderProjects.partial', { n: removed, reason: failed }); return; }
      close();
      toast(sidebarText('sidebar.folderProjects.done', { n: removed }), 4000);
    })();
  });
}
