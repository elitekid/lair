/**
 * Use the OS folder picker in local windows and the host folder browser in remote windows.
 * Remote selection grants this device host permission for ten minutes to open a new chat, workspace, project or terminal in that folder.
 */
import type { HostPickPurpose } from '../shared/contracts.js';
import { dismissModal, isTopModal, onModalDismiss, openModal, toast } from './modals.js';
import { hostSupports } from './host-features.js';
import { GUEST_FEATURE_BROWSE_HIDDEN } from '../remote/shared.js';
import { messageOf, node } from './util.js';
import { t as mt } from '../shared/i18n/work-misc.js';

interface Listing { path: string; parent: string | null; entries: Array<{ name: string; path: string }>; truncated: boolean }

/** Pick a folder. Remote windows receive host authorization limited to the requested purpose and unusable for other actions. */
export async function chooseFolder(purpose: HostPickPurpose, heading = mt('workMisc.hostFolder.heading'), hint?: string): Promise<string | null> {
  if (window.lair.remote.mode !== 'remote') return window.lair.chooseFolder(purpose === 'browse' || purpose === 'folder-root' ? purpose : undefined);
  return hostFolderPicker(purpose, heading, hint);
}

function hostFolderPicker(purpose: HostPickPurpose, heading: string, hint?: string): Promise<string | null> {
  return new Promise(resolve => {
    // Cancel any previous picker, resolving its caller with null and restoring input blocking and focus.
    dismissModal('.modal-overlay[data-host-folder]');
    const overlay = node('div', 'modal-overlay');
    overlay.dataset.hostFolder = '';
    const modal = node('div', 'modal lair-host-folder');
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', heading);
    const title = node('div', 'modal-title', heading);
    const where = node('div', 'modal-body lair-host-folder-path');
    const list = node('div', 'lair-host-folder-list');
    const note = node('div', 'sp-desc', hint ?? mt('workMisc.hostFolder.hint'));
    const buttons = node('div', 'modal-buttons');
    const up = node('button', 'btn btn-ghost', mt('workMisc.hostFolder.up')); up.type = 'button';
    const cancel = node('button', 'btn btn-ghost modal-cancel', mt('workMisc.hostFolder.cancel')); cancel.type = 'button';
    const choose = node('button', 'btn btn-primary modal-confirm', mt('workMisc.hostFolder.choose')); choose.type = 'button';
    buttons.append(up, cancel, choose);
    // Omit the hidden folders row for imports or unsupported hosts. Start unchecked for each dialog.
    let showHidden = false;
    let hiddenRow: HTMLElement | null = null;
    if (purpose !== 'import' && hostSupports(GUEST_FEATURE_BROWSE_HIDDEN)) {
      hiddenRow = node('label', 'lair-host-folder-hidden');
      const box = node('input'); box.type = 'checkbox';
      hiddenRow.append(box, ` ${mt('workMisc.hostFolder.showHidden')}`);
      box.addEventListener('change', () => { showHidden = box.checked; void open(current?.path); });
    }
    modal.append(title, where, list, ...(hiddenRow ? [hiddenRow] : []), note, buttons);
    overlay.append(modal);
    document.body.append(overlay);
    // Follow the common modal lifecycle with background blocking, Tab cycling, initial focus on Cancel and focus restoration on close.
    const release = openModal(overlay, modal, cancel);
    let current: Listing | null = null;
    let done = false;
    const close = (value: string | null) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      release();
      resolve(value);
    };
    const onKey = (event: KeyboardEvent) => { if (isTopModal(overlay) && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(null); } };
    document.addEventListener('keydown', onKey, true);
    let openSeq = 0;
    const open = async (path?: string) => {
      const seq = ++openSeq;
      list.replaceChildren(node('div', 'sp-desc', mt('workMisc.hostFolder.loading')));
      let next: Listing;
      try {
        next = await window.lair.remote.guest({ kind: 'browse', purpose, ...(path ? { path } : {}), ...(showHidden ? { hidden: true } : {}) }) as Listing;
      } catch (reason) {
        // Discard late responses from earlier requests.
        if (seq !== openSeq) return;
        list.replaceChildren(node('div', 'sp-desc', mt('workMisc.hostFolder.openFailed', { reason: messageOf(reason) })));
        return;
      }
      if (seq !== openSeq) return;
      current = next;
      where.textContent = current.path;
      up.disabled = !current.parent;
      list.replaceChildren(...current.entries.map(entry => {
        const row = node('button', 'folder-picker-row', entry.name);
        row.type = 'button';
        row.addEventListener('click', () => { void open(entry.path); });
        return row;
      }), ...(current.entries.length ? [] : [node('div', 'sp-desc', mt('workMisc.hostFolder.empty'))]),
      ...(current.truncated ? [node('div', 'sp-desc', mt('workMisc.hostFolder.truncated'))] : []));
    };
    up.addEventListener('click', () => { if (current?.parent) void open(current.parent); });
    cancel.addEventListener('click', () => close(null));
    choose.addEventListener('click', () => {
      if (!current) return;
      choose.disabled = true;
      void window.lair.remote.guest({ kind: 'pick', path: current.path, purpose }).then(
        value => close(typeof value === 'string' ? value : null),
        reason => { choose.disabled = false; toast(mt('workMisc.hostFolder.pickFailed', { reason: messageOf(reason) }), 6000); });
    });
    overlay.addEventListener('click', event => { if (event.target === overlay) close(null); });
    onModalDismiss(overlay, () => close(null));
    void open();
  });
}
