import { t } from '../../shared/i18n/settings-panels.js';
import { closeContextMenuIn, registerContextMenu } from '../context-menu.js';
import { node } from '../util.js';

// The embedded browser reassesses overlap on class changes to direct body children.
function appendNotice(box: HTMLElement): void {
  let root = document.getElementById('update-notices');
  if (!root) {
    root = node('div');
    root.id = 'update-notices';
    root.setAttribute('aria-live', 'polite');
    document.body.append(root);
  }
  root.append(box);
  root.className = 'notices-' + root.childElementCount;
}

function dismiss(box: HTMLElement): void {
  closeContextMenuIn(box);
  const root = box.parentElement;
  box.remove();
  if (root && !root.childElementCount) root.remove();
  else if (root) root.className = 'notices-' + root.childElementCount;
}

function notice(title: string, label: string, run: () => void, detail?: string): HTMLElement {
  const box = node('div', 'toast show update-notice');
  const head = node('div', 'update-notice-head');
  const close = node('button', 'icon-btn', '×');
  close.type = 'button';
  close.setAttribute('aria-label', t('settingsPanels.rn.close'));
  close.onclick = () => dismiss(box);
  const action = node('button', detail ? 'btn btn-primary' : 'btn btn-ghost', label);
  action.type = 'button';
  action.onclick = () => { dismiss(box); run(); };
  head.append(node('strong', '', title));
  if (detail) {
    const later = node('button', 'btn btn-ghost', t('settingsPanels.update.later'));
    later.type = 'button';
    later.onclick = close.onclick;
    const foot = node('div', 'update-notice-actions');
    foot.append(later, action);
    box.append(head, node('div', 'update-notice-detail', detail), foot);
  } else {
    head.append(action);
    box.append(head);
  }
  head.append(close);
  return box;
}

export function showNews(version: string, open: () => void): void {
  const box = notice('Lair ' + version, t('settingsPanels.rn.news'), open);
  appendNotice(box);
}

export function wireUpdateNotices(): void {
  const stop = registerContextMenu({
    selector: '.update-notice, #update-ready',
    longPress: true,
    build: target => {
      const buttons = target.id === 'update-ready' ? [target as HTMLButtonElement] : Array.from(target.querySelectorAll<HTMLButtonElement>('button.btn'));
      return [buttons.filter(button => !button.disabled).map(button => ({
        label: button.textContent ?? '',
        run: () => { if (button.isConnected) button.click(); },
      }))];
    },
  });
  window.addEventListener('pagehide', stop, { once: true });
}

let current = '';
const seen = new Set<string>();

/** If actions change for the same version (one device to two), update only an open notice. */
export function syncReadyNotice(version: string, label: string, busy: boolean, detail: string, run: () => void): void {
  const key = version && JSON.stringify([version, label, busy, detail]);
  if (current === key) return;
  current = key;
  const button = document.getElementById('update-ready') as HTMLButtonElement;
  const existing = document.getElementById('update-ready-notice');
  if (existing) dismiss(existing);
  button.hidden = !version;
  if (!version) {
    closeContextMenuIn(button);
    button.onclick = null;
    return;
  }
  button.lastElementChild!.textContent = t('settingsPanels.update.ready');
  const show = () => {
    if (document.getElementById('update-ready-notice')) return;
    const box = notice(t('settingsPanels.update.ready'), label, run, detail);
    box.id = 'update-ready-notice';
    box.querySelector<HTMLButtonElement>('.btn-primary')!.disabled = busy;
    appendNotice(box);
  };
  button.onclick = show;
  if (!seen.has(version)) {
    const seenKey = 'lair.update.ready.' + version;
    try {
      if (localStorage.getItem(seenKey) !== version) {
        localStorage.setItem(seenKey, version);
        show();
      }
    } catch { show(); }
    seen.add(version);
  }
  if (existing) show();
}
