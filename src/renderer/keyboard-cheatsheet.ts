// Show active shortcuts including user overrides and web bindings in columns by command group. List single keys following the pane leader separately.
// Use shared .modal-overlay, .modal and openModal from modals.ts. Close via button, Esc, outside click or settings. Remove all handlers including the single document keydown listener on close.
// Match settings shortcut display with formatKey and kbd.bd-sc-key chips.
import { COMMAND_GROUP_ORDER, COMMAND_INFO, type CommandId, type ScreenCommandId } from '../shared/commands.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t } from '../shared/i18n/keyboard.js';
import { concreteKey, keyFromEvent, webKeyClass } from '../logic/keybindings.js';
import { formatKey } from './accelerator.js';
import { keyLabel, keysOf } from './keybindings.js';
import { MAC_KEYS } from './mac-keys.js';
import { dismissModal, isTopModal, onModalDismiss, openModal } from './modals.js';
import { leaderRows } from './pane-leader-rows.js';
import { node } from './util.js';
import { isWebClient } from './web-notify.js';

const OVERLAY = '.kb-cheat-overlay';

function chips(keys: readonly string[]): HTMLElement {
  const holder = node('span', 'kb-cheat-keys');
  for (const key of keys) holder.append(node('kbd', 'bd-sc-key', key));
  return holder;
}

function row(name: string, keys: readonly string[]): HTMLElement {
  const line = node('div', 'kb-cheat-row');
  line.append(node('span', 'kb-cheat-name', name), chips(keys));
  return line;
}

/** Keys accepted in this window, excluding shortcuts intercepted by the browser on web. */
function shownKeys(id: CommandId): string[] {
  const web = isWebClient();
  return keysOf(id).filter(key => !(web && webKeyClass(key, MAC_KEYS) === 'uncatchable')).map(key => formatKey(key, MAC_KEYS));
}

function buildGroups(listed: readonly CommandId[]): HTMLElement {
  const groups = node('div', 'kb-cheat-groups');
  for (const group of COMMAND_GROUP_ORDER) {
    const rows: HTMLElement[] = [];
    for (const id of listed) {
      if (COMMAND_INFO[id].group !== group) continue;
      const keys = shownKeys(id);
      if (keys.length) rows.push(row(commandsText(`commands.${id}`), keys));
    }
    if (!rows.length) continue;
    const section = node('section', 'kb-cheat-group');
    section.append(node('h3', 'kb-cheat-heading', commandsText(`commands.group.${group}`)), ...rows);
    groups.append(section);
  }
  // Single keys after the pane leader
  const leader = node('section', 'kb-cheat-group kb-cheat-leader');
  leader.append(node('h3', 'kb-cheat-heading', t('keyboard.cheat.leader')));
  const leaderLabel = keyLabel('pane-leader');
  if (leaderLabel) leader.append(node('p', 'kb-cheat-note', t('keyboard.cheat.leaderKey', { key: leaderLabel })));
  for (const item of leaderRows()) leader.append(row(item.label, item.keys));
  groups.append(leader);
  return groups;
}

/** Open the shortcut overview or close it if already visible. */
/** listed contains available window commands. The registry passes the run executor to avoid circular dependencies. */
export function openKeyboardCheatsheet(listed: readonly CommandId[], run: (id: ScreenCommandId) => void): void {
  if (document.querySelector(OVERLAY)) { dismissModal(OVERLAY); return; }
  const overlay = node('div', 'modal-overlay kb-cheat-overlay');
  const modal = node('div', 'modal kb-cheat');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', t('keyboard.cheat.title'));

  const head = node('div', 'kb-cheat-head');
  const settings = node('button', 'btn btn-sm btn-ghost kb-cheat-settings', t('keyboard.cheat.settings'));
  settings.type = 'button';
  const close = node('button', 'btn btn-sm kb-cheat-close', t('keyboard.cheat.close'));
  close.type = 'button';
  const actions = node('div', 'kb-cheat-actions');
  actions.append(settings, close);
  head.append(node('div', 'modal-title kb-cheat-title', t('keyboard.cheat.title')), actions);

  const body = buildGroups(listed);
  if (!body.children.length) body.append(node('p', 'kb-cheat-note', t('keyboard.cheat.empty')));
  modal.append(head, body);
  overlay.append(modal);
  document.body.append(overlay);

  const release = openModal(overlay, modal, close);
  let done = false;
  const onKey = (event: KeyboardEvent): void => {
    if (event.isComposing || !isTopModal(overlay)) return;
    if (event.key !== 'Escape') {
      // Close on another press of the effective opening shortcut. Leave other keys alone.
      if (event.repeat) return;
      const pressed = keyFromEvent({
        key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
        altGraph: event.getModifierState?.('AltGraph') ?? false,
      }, MAC_KEYS);
      if (!pressed || !keysOf('keyboard-cheatsheet').some(key => concreteKey(key, MAC_KEYS) === pressed.concrete)) return;
    }
    event.preventDefault();
    event.stopPropagation();
    finish();
  };
  const finish = (): void => {
    if (done) return;
    done = true;
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pagehide', finish);
    overlay.remove();
    release();
  };
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('pagehide', finish, { once: true });
  onModalDismiss(overlay, finish);
  close.addEventListener('click', finish);
  settings.addEventListener('click', () => { finish(); run('keyboard-shortcuts'); });
  // Require both press and release on the overlay to avoid closing on drags.
  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) finish(); downOnOverlay = false; });
}
