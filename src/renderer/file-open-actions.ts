// Viewer header buttons and menus share checks and actions for revealing files and opening them in the default browser.
// Avoid importing heavy UI modules like composer to prevent cycles with the direct caller panels/viewer.ts.
import type { MenuItem } from './context-menu.js';
import { editorLabel } from './external-editor.js';
import { hostSupports } from './host-features.js';
import { toast } from './modals.js';
import { messageOf } from './util.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';
import { isWebClient } from './web-notify.js';
import { GUEST_FEATURE_BROWSER_OPEN, GUEST_FEATURE_REMOTE_EDITOR } from '../remote/shared.js';
import type { ExternalEditor, FileTarget } from '../shared/contracts.js';
import { BROWSER_EDITOR_ID, HTML_FILE_PATTERN } from '../shared/external-open.js';
import { t as changesText } from '../shared/i18n/changes.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as fpText } from '../shared/i18n/file-preview.js';

export type Source = (typeof import('../shared/schedule-lists').OPEN_ON_PC_SOURCES)[number];

/** Append the opening location in remote windows and on the web. */
export function where(label: string): string {
  return remoteGuestWindow() ? contextText('contextMenu.act.onHost', { label }) : label;
}

/** Current reason external opening is blocked, otherwise undefined. */
export function editorBlocked(): string | undefined {
  if (remoteGuestWindow() && !hostSupports(GUEST_FEATURE_REMOTE_EDITOR)) return changesText('changes.editor.remoteNone');
  if (!inputOpen()) return inputBlockReason() || contextText('contextMenu.blocked.busy');
  return undefined;
}

export async function openWith(folder: string, path: string, editor: ExternalEditor, source?: Source, line?: number) {
  if (editorBlocked()) { toast(editorBlocked()!, 5000); return; }
  try {
    await window.lair.openInEditor({ folder, path, editor: editor.id, ...(source ? { source } : {}), ...(editor.line && line ? { line } : {}) });
    if (remoteGuestWindow()) toast(changesText('changes.editor.remoteOpened', { name: editorLabel(editor), target: path || folder }), 4000);
  } catch (reason) { toast(changesText('changes.editor.openError', { name: editorLabel(editor), reason: messageOf(reason) }), 6000); }
}

const REVEAL = { id: 'reveal', name: '', line: false } as ExternalEditor;

/** Reveal the file from either the header button or menu. */
export function revealFile(folder: string, path: string, source?: Source): void {
  void openWith(folder, path, REVEAL, source);
}

/** Reveal label including the opening location in connected windows. */
export function revealLabel(): string {
  return where(editorLabel(REVEAL));
}

/** Reveal in Finder, Windows Explorer or the Linux file manager. An empty path means the folder itself. */
export function revealItem(folder: string, path: string, source?: Source): MenuItem {
  return { label: revealLabel(), disabled: editorBlocked(), run: () => { revealFile(folder, path, source); } };
}

/** HTML browser target. Web clients need target to obtain the new tab URL. */
export interface BrowserFile { folder: string; path: string; source?: Source; target?: FileTarget }

/** Can HTML open in a new tab on the web, the connected computer's default browser in remote windows or the local default browser otherwise? */
export function browserOpenable(path: string): boolean {
  if (!HTML_FILE_PATTERN.test(path)) return false;
  if (isWebClient()) return true;
  if (remoteGuestWindow()) return hostSupports(GUEST_FEATURE_BROWSER_OPEN);
  return true;
}

/** Browser action label. Omit the location on the web because this browser opens it. */
export function browserLabel(): string {
  return isWebClient() ? fpText('filePreview.open.newTab') : where(fpText('filePreview.open.browser'));
}

/** Current reason browser opening is blocked. Always available in the current web browser. */
export function browserBlocked(): string | undefined {
  return isWebClient() ? undefined : editorBlocked();
}

/** Open HTML. On the web, create the tab during the click before awaiting to avoid popup blocking, then navigate when the URL arrives. Otherwise use openWith. */
export function openHtmlInBrowser(file: BrowserFile): void {
  if (!isWebClient()) {
    void openWith(file.folder, file.path, { id: BROWSER_EDITOR_ID, name: '', line: false } as ExternalEditor, file.source);
    return;
  }
  const opened = window.open('', '_blank');
  if (!opened) { toast(fpText('filePreview.open.popupBlocked'), 5000); return; }
  opened.opener = null;
  const target = file.target;
  if (!target) { opened.close(); toast(fpText('filePreview.open.failed'), 5000); return; }
  void window.lair.fileCanvas(target).catch(() => null).then(url => {
    if (!url) { opened.close(); toast(fpText('filePreview.open.failed'), 5000); return; }
    opened.location.replace(url);
  });
}

/** Browser menu entry. Return an empty array for non-HTML or unavailable actions, including missing target on the web. */
export function browserItem(file: BrowserFile): MenuItem[] {
  if (!browserOpenable(file.path)) return [];
  if (isWebClient() && !file.target) return [];
  return [{ label: browserLabel(), disabled: browserBlocked(), run: () => { openHtmlInBrowser(file); } }];
}
