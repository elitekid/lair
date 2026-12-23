// Project auto-compaction threshold dialog shares project-folders.ts modal lifecycle and the settings select.lair-input.lair-auto-compact component.
// Save immediately on selection without a save button. Options inherit global settings, disable compaction or specify 150k, 200k or 250k.
import type { Project } from '../shared/contracts.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { compactSelectHtml, inheritedAutoCompact, projectChoice, saveAutoCompactOverride } from './auto-compact-settings.js';
import { dismissModal, isTopModal, onModalDismiss, openModal } from './modals.js';
import { app, onStateAccepted } from './state.js';
import { node } from './util.js';

const OVERLAY = '.modal-overlay[data-project-auto-compact]';

/** Reopen the project threshold dialog after closing any existing instance. Skip unregistered projects. */
export function openProjectAutoCompact(projectId: string): void {
  const find = (): Project | undefined => app.snapshot?.projects.find(item => item.id === projectId);
  if (!find()) return;
  dismissModal(OVERLAY);
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.projectAutoCompact = '';
  const modal = node('div', 'modal lair-folders');
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true');
  const title = node('div', 'modal-title');
  const field = node('div', 'lair-folders-row');
  const note = node('div', 'modal-body lair-folders-note', shellText('shell.autoCompact.project.note'));
  const buttons = node('div', 'modal-buttons');
  const closeButton = node('button', 'btn btn-ghost modal-cancel', commonText('common.close')); closeButton.type = 'button';
  buttons.append(closeButton);
  modal.append(title, field, note, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, closeButton);

  let busy = false;
  let closed = false;
  let renderedKey = '';

  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
  };

  /** Redraw only on name, saved value, inherited value or busy state changes. Close on deregistration. */
  const render = () => {
    if (closed) return;
    const project = find();
    if (!project) { close(); return; }
    const picked = projectChoice(projectId);
    const inherited = inheritedAutoCompact(undefined);
    const locked = busy || app.backendUnavailable;
    const key = JSON.stringify([project.name, picked, inherited, locked]);
    if (key === renderedKey) return;
    renderedKey = key;
    title.textContent = shellText('shell.autoCompact.project.title', { name: project.name });
    const hadFocus = field.contains(document.activeElement);
    field.innerHTML = compactSelectHtml(picked, inherited, {
      className: 'lair-input lair-auto-compact', label: shellText('shell.autoCompact.override.label'), disabled: locked, plainInherit: true,
    });
    const select = field.querySelector('select');
    select?.addEventListener('change', () => { void apply(select.value); });
    if (hadFocus) select?.focus();
  };

  const apply = async (choice: string) => {
    if (busy || choice === projectChoice(projectId)) return;
    busy = true; render();
    try { await saveAutoCompactOverride({ projectId }, choice); }
    finally {
      busy = false; render();
      if (!closed && (!document.activeElement || document.activeElement === document.body)) closeButton.focus();
    }
  };

  const unsubscribe = onStateAccepted(render);
  const onKey = (event: KeyboardEvent) => { if (event.isComposing || event.keyCode === 229) return; if (isTopModal(overlay) && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  closeButton.addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  onModalDismiss(overlay, close);
  render();
}
