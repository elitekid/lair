/**
 * Small components for the shared settings frame.
 * - Pin Quit Lair below settings navigation (quit on this device for remote windows). Keep it visible because closing the window leaves the app running.
 * - The settings target selector determines what changes in remote windows. Label only rows mixing targets within a selection, such as dictation language.
 *   Use the small settings title badge (.sp-cap-en) from the production UI.
 */
import { t as shellText } from '../shared/i18n/shell.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { wireCaptureShortcut } from './capture-shortcut.js';
import { runRowSave } from './inline-save.js';
import { node } from './util.js';

/**
 * Split row help into the first sentence and expandable details. Return only the first span for a single sentence.
 * wasOpen preserves expanded details across renders.
 */
export function descNodes(text: string, more: string, wasOpen: boolean): Node[] {
  const match = /^(.+?[.!?。])\s+(\S[\s\S]*)$/.exec(text);
  const first = node('span', 'sp-desc', match ? match[1] : text);
  if (!match) return [first];
  const details = document.createElement('details');
  details.className = 'cv-more';
  details.open = wasOpen;
  details.append(node('summary', '', more), node('span', 'sp-desc', match[2]));
  return [first, details];
}

function targetTag(host: boolean, title?: string): HTMLElement {
  const tag = node('span', `sp-cap-en lair-target-tag${host ? ' is-host' : ''}`, host ? panesText('panes.frame.tagHost') : panesText('panes.frame.tagThis'));
  tag.title = title ?? (host ? panesText('panes.frame.tagHostTip') : panesText('panes.frame.tagThisTip'));
  return tag;
}

/** Wrap the row title preceding the description only once to align it with the badge. */
function rowTitle(row: HTMLElement): HTMLElement | null {
  const label = row.querySelector<HTMLElement>(':scope > .sp-label');
  if (!label) return null;
  const name = label.querySelector<HTMLElement>(':scope > .cv-name');
  if (name) return name;
  const done = label.querySelector<HTMLElement>(':scope > .lair-row-title');
  if (done) return done;
  const first = label.firstChild;
  if (!first || first.nodeType !== Node.TEXT_NODE) return null;
  const title = node('span', 'lair-row-title');
  label.insertBefore(title, first);
  title.append(first);
  return title;
}

/** Add or update a row target badge in remote windows. Do nothing in local windows. */
export function setRowTarget(row: HTMLElement, target: 'host' | 'device', title?: string): void {
  if (window.lair.remote.mode !== 'remote') return;
  const holder = rowTitle(row);
  if (!holder) return;
  holder.querySelector('.lair-target-tag')?.remove();
  holder.append(targetTag(target === 'host', title));
}

export function wireFrame(): void {
  wireCaptureShortcut();
  const remote = window.lair.remote.mode === 'remote';
  const label = document.getElementById('quit-app-label');
  if (label) label.textContent = remote ? shellText('shell.quitAppRemote') : shellText('shell.rowCloseBehavior.seOpt');
  document.getElementById('quit-app-btn')?.addEventListener('click', () => window.lair.quitApp());
  // Hide the informational quit button on the web. Closing the browser tab suffices because there is no app to quit.
  if (window.lair.appInfo.version === 'web') for (const id of ['quit-app-btn', 'quit-app-desc']) document.getElementById(id)?.classList.add('hidden');
  const desc = document.getElementById('quit-app-desc');
  // Window close behavior is a device setting only on Windows. On macOS the app keeps running in the background.
  const describe = (background: boolean): void => {
    if (!desc) return;
    desc.textContent = remote ? shellText('shell.quitAppDescRemote')
      : background ? shellText('shell.quitAppDesc') : shellText('shell.quitAppDescClose');
  };
  if (window.lair.platform === 'darwin') { describe(true); return; }
  describe(false);
  const row = document.getElementById('row-close-behavior');
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-close-mode]'));
  const show = (state: { mode: 'quit' | 'background' } | null): void => {
    if (!state) return;
    if (row) row.hidden = window.lair.platform !== 'win32';
    describe(state.mode === 'background');
    for (const button of buttons) {
      const on = button.dataset.closeMode === state.mode;
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }
  };
  // On save failure, show the reason and retry action at the row end, reenter with the same mode on retry and reset selection to the saved value.
  const save = (mode: 'quit' | 'background'): Promise<boolean> => {
    let saved: { mode: 'quit' | 'background' } | null = null;
    return runRowSave('row-close-behavior', async () => {
      try { saved = await window.lair.closeBehavior.set(mode); } catch (error) {
        // Saving fails if the notification area icon cannot be created.
        throw new Error((error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''));
      }
    }, async () => {
      if (saved) { show(saved); return; }
      show(await window.lair.closeBehavior.get().catch(() => null) ?? { mode: 'quit' });
    }, () => save(mode));
  };
  for (const button of buttons) button.addEventListener('click', () => { void save(button.dataset.closeMode === 'background' ? 'background' : 'quit'); });
  void window.lair.closeBehavior.get().then(show, () => undefined);
}
