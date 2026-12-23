// Wire and sync browser and file location buttons in the viewer header.
// Share eligibility and execution with menus via file-open-actions.ts. Handle only presentation and clicks here.
import { GUEST_FEATURE_REMOTE_EDITOR } from '../../remote/shared.js';
import { browserBlocked, browserLabel, browserOpenable, editorBlocked, openHtmlInBrowser, revealFile, revealLabel, type BrowserFile } from '../file-open-actions.js';
import { hostSupports } from '../host-features.js';
import { icon } from '../icon-render.js';
import { remoteGuestWindow } from '../view-only.js';
import { isWebClient } from '../web-notify.js';

/** Match viewer.ts el locally to avoid circular imports. */
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Wire both icons and handlers once. current resolves the front file at click time. */
export function wireViewerOpenButtons(current: () => BrowserFile | null): void {
  el('file-open-browser').innerHTML = icon('globe', 16);
  el('file-reveal').innerHTML = icon('folder-open', 16);
  el('file-open-browser').addEventListener('click', () => {
    const file = current();
    if (file) openHtmlInBrowser(file);
  });
  el('file-reveal').addEventListener('click', () => {
    const file = current();
    if (file) revealFile(file.folder, file.path, file.source);
  });
}

/** Compare each render and write button state only on change. */
function paint(button: HTMLButtonElement, shown: boolean, title: string, disabled: boolean): void {
  if (button.hidden !== !shown) button.hidden = !shown;
  if (!shown) return;
  if (button.disabled !== disabled) button.disabled = disabled;
  if (button.title !== title) button.title = title;
  if (button.getAttribute('aria-label') !== title) button.setAttribute('aria-label', title);
}

/** Sync both buttons to the front file with lightweight memory checks only. Avoid DOM scans, layout reads and IPC. */
export function syncViewerOpenButtons(file: { path: string; target?: unknown } | null): void {
  const browser = el<HTMLButtonElement>('file-open-browser');
  const reveal = el<HTMLButtonElement>('file-reveal');
  if (!file) { paint(browser, false, '', false); paint(reveal, false, '', false); return; }
  const browserShown = browserOpenable(file.path) && (!isWebClient() || Boolean(file.target));
  const browserReason = browserBlocked();
  paint(browser, browserShown, browserReason || browserLabel(), Boolean(browserReason));
  const revealShown = (!remoteGuestWindow() || hostSupports(GUEST_FEATURE_REMOTE_EDITOR));
  const revealReason = editorBlocked();
  paint(reveal, revealShown, revealReason || revealLabel(), Boolean(revealReason));
}
