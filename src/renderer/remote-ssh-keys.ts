/**
 * Receiving devices allowed to connect via SSH, under SSH route details in the wizard.
 * Read once on first render into module state. Update only from removal or registration results as in remote-tailscale-serve.ts.
 * Register a shared row context menu with only Remove. Close menus from this list on redraw.
 * Decide solely from response ok and code.
 */
import { closeContextMenuIn, registerContextMenu, type MenuGroup } from './context-menu.js';
import { confirmDialog, toast } from './modals.js';
import { node } from './util.js';
import { t } from '../shared/i18n/remote.js';

export interface SshKeysDeps {
  cvRow(id: string, title: string, desc: Node[], ...side: HTMLElement[]): HTMLElement;
  descText(text: string): HTMLElement;
  button(label: string, onClick: () => void, options?: { danger?: boolean; primary?: boolean; disabled?: boolean; role?: string }): HTMLButtonElement;
  cvCard(...rows: Node[]): HTMLElement;
  rerender(force?: boolean): void;
  busy(): boolean;
  locked(): boolean;
}

interface KeyEntry { id: string; name: string; keyType: string }
type KeysResult = { ok: true; keys: KeyEntry[] } | { ok: false; code: 'unreadable' | 'failed' };
type EditResult = { ok: true; removed: number } | { ok: false; code: string };

const LIST_ID = 'row-remote-ssh-keys';
let state: 'unknown' | 'reading' | 'known' | 'failed' | 'unreadable' = 'unknown';
let keys: KeyEntry[] = [];
let requested = false;
let working = false;
let message = '';
/** Show administrator confirmation guidance if reading, registration or removal exceeds this many milliseconds. */
const WAIT_HINT_MS = 3000;
let waitHint = false;
let waitTimer: ReturnType<typeof setTimeout> | null = null;
let deps: SshKeysDeps | null = null;
/** Preserve input across renders. Public keys are public information. */
const draft = { publicKey: '', name: '' };

/** Value included in the render key. */
export const sshKeysKey = (): string => JSON.stringify([state, keys, working, message, waitHint]);

/** Read only once initially. */
export function ensureSshKeysRead(next: SshKeysDeps): void {
  deps = next;
  if (requested) return;
  requested = true;
  void Promise.resolve().then(reread);
}

/** Show guidance for long operations. Hide it and clear the timer on completion. */
function setWaiting(on: boolean): void {
  if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
  waitHint = false;
  if (on) waitTimer = setTimeout(() => { waitTimer = null; waitHint = true; deps?.rerender(true); }, WAIT_HINT_MS);
}

async function reread(): Promise<void> {
  if (!deps || state === 'reading') return;
  const d = deps;
  state = 'reading'; setWaiting(true); d.rerender(true);
  try {
    const result = await window.lair.remote.ssh({ kind: 'keys' }) as KeysResult;
    if (result.ok) { keys = result.keys; state = 'known'; }
    else { keys = []; state = result.code === 'unreadable' ? 'unreadable' : 'failed'; }
  } catch { keys = []; state = 'failed'; }
  setWaiting(false);
  d.rerender(true);
}

async function remove(entry: KeyEntry): Promise<void> {
  if (!deps || working || deps.busy() || deps.locked()) return;
  const d = deps;
  const ok = await confirmDialog({ title: t('remote.ssh.keys.removeTitle', { name: entry.name }), body: t('remote.ssh.keys.removeBody'), confirmLabel: t('remote.ssh.keys.delete'), danger: true });
  if (!ok) return;
  working = true; message = ''; setWaiting(true); d.rerender(true);
  try {
    const result = await window.lair.remote.ssh({ kind: 'remove-key', id: entry.id }) as EditResult;
    if (result.ok) toast(t('remote.ssh.keys.removed', { name: entry.name }), 3000);
    else message = result.code === 'cancelled' ? t('remote.ssh.keys.denied') : t('remote.ssh.keys.removeFailed');
  } catch { message = t('remote.ssh.keys.removeFailed'); }
  setWaiting(false);
  working = false;
  await reread();
}

async function add(): Promise<void> {
  if (!deps || working || deps.busy() || deps.locked()) return;
  const d = deps;
  const publicKey = draft.publicKey.trim();
  const deviceName = draft.name.trim();
  if (!publicKey || !deviceName) { message = t('remote.ssh.keys.needBoth'); d.rerender(true); return; }
  working = true; message = ''; setWaiting(true); d.rerender(true);
  try {
    const result = await window.lair.remote.ssh({ kind: 'add-key', publicKey, deviceName }) as EditResult;
    if (result.ok) { draft.publicKey = ''; draft.name = ''; toast(t('remote.ssh.keys.added', { name: deviceName }), 3000); }
    else message = result.code === 'invalid' ? t('remote.ssh.keys.invalid') : result.code === 'cancelled' ? t('remote.ssh.keys.denied') : t('remote.ssh.keys.addFailed');
  } catch { message = t('remote.ssh.keys.addFailed'); }
  setWaiting(false);
  working = false;
  await reread();
}

function textInput(id: string, placeholder: string, key: keyof typeof draft): HTMLInputElement {
  const element = node('input', 'lair-input lair-remote-input');
  element.id = id;
  element.placeholder = placeholder;
  element.setAttribute('aria-label', placeholder);
  element.value = draft[key];
  element.spellcheck = false;
  element.autocomplete = 'off';
  element.disabled = working;
  element.addEventListener('input', () => { draft[key] = element.value; });
  return element;
}

/** Card containing rows and registration fields. Close its open menu just before redraw. */
export function sshKeysCard(next: SshKeysDeps): HTMLElement {
  deps = next;
  const d = next;
  const slot = document.getElementById('remote-route-body');
  if (slot) closeContextMenuIn(slot, '.rs-sshkey-row');
  const rows: Node[] = [];
  const locked = d.locked() || working;
  const head = d.cvRow(LIST_ID, t('remote.ssh.keys.title'), [d.descText(
    state === 'reading' ? t(waitHint ? 'remote.ssh.keys.waiting' : 'remote.ssh.keys.reading')
      : state === 'unreadable' ? t('remote.ssh.keys.unreadable')
        : state === 'failed' ? t('remote.ssh.keys.failed')
          : state === 'unknown' ? t('remote.ssh.keys.reading')
            : keys.length ? t('remote.ssh.keys.desc') : t('remote.ssh.keys.empty'))],
  d.button(t('remote.tsServe.reread'), () => { void reread(); }, { disabled: state === 'reading' || working, role: 'ssh-keys-reread' }));
  rows.push(head);
  for (const entry of state === 'known' ? keys : []) {
    const row = node('div', 'sp-row rs-dev-row rs-sshkey-row');
    row.id = `row-ssh-key-${entry.id}`;
    row.dataset.keyId = entry.id;
    const label = node('div', 'sp-label');
    const name = node('span', 'cv-name');
    // Display underscores as spaces only in the list. Preserve stored names.
    name.append(node('span', '', entry.name.replace(/_/g, ' ')));
    label.append(name, node('span', 'cv-desc sp-desc lair-wrap', entry.keyType));
    const side = node('div', 'lair-setup-side rs-item-side');
    side.append(d.button(t('remote.ssh.keys.delete'), () => { void remove(entry); }, { danger: true, disabled: locked, role: `ssh-key-delete-${entry.id}` }));
    row.append(label, side);
    rows.push(row);
  }
  const addRow = node('div', 'sp-row sp-stack');
  addRow.id = 'row-remote-ssh-key-add';
  const addLabel = node('div', 'sp-label');
  const addName = node('span', 'cv-name');
  addName.append(node('span', '', t('remote.ssh.keys.addTitle')));
  addLabel.append(addName, node('span', 'cv-desc sp-desc lair-wrap', t('remote.ssh.keys.addDesc')));
  const fields = node('div', 'rs-field');
  fields.append(textInput('remote-ssh-key-public', 'ssh-ed25519 AAAA…', 'publicKey'), textInput('remote-ssh-key-name', t('remote.ssh.keys.namePlaceholder'), 'name'),
    d.button(t('remote.ssh.keys.add'), () => { void add(); }, { primary: true, disabled: locked, role: 'ssh-key-add' }));
  addRow.append(addLabel, fields);
  rows.push(addRow);
  if (working && waitHint) rows.push(node('p', 'sp-desc lair-wrap lair-remote-form-note', t('remote.ssh.keys.waiting')));
  if (message) rows.push(node('p', 'sp-desc lair-wrap lair-remote-form-note is-error', message));
  return d.cvCard(...rows);
}

function menuGroups(element: Element): MenuGroup[] | null {
  const d = deps;
  const id = (element as HTMLElement).dataset.keyId;
  const entry = keys.find(item => item.id === id);
  if (!d || !entry) return null;
  const why = working || d.busy() ? { disabled: t('remote.dev.savingWait') } : d.locked() ? { disabled: t('remote.dev.screenLockedPerm') } : {};
  return [[{ label: t('remote.ssh.keys.delete'), danger: true, ...why, run: () => { void remove(entry); } }]];
}

/** Register the device key row context menu and return its cleanup function. */
export function registerSshKeyMenu(): () => void {
  return registerContextMenu({ selector: '.rs-sshkey-row', longPress: true, build: element => menuGroups(element) });
}
