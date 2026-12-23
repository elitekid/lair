// Confirm once before registering or grouping broad folders such as drives, home, system or secret directories.
// The backend inspect-folder-scope classifies folders. The UI selects wording by kind and the caller includes broad: true when saving.
import type { BroadKind } from '../shared/requests/project-folders.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { screenCodeOf } from '../shared/i18n/wire.js';
import { icon } from './icon-render.js';
import { confirmDialog } from './modals.js';
import { node } from './util.js';

export interface BroadConfirmOptions { purpose: 'register' | 'bundle' | 'relocate'; chats?: number }

const SUMMARY_KEYS = {
  drive: 'sidebar.broad.summary.drive',
  home: 'sidebar.broad.summary.home',
  system: 'sidebar.broad.summary.system',
  secret: 'sidebar.broad.summary.secret',
} as const satisfies Record<BroadKind, string>;

/**
 * Check for broad scope and confirm if needed. Return 'not-broad' for narrow or blocked folders and failed inspections
 * so the caller proceeds with the usual save request, which displays any rejection.
 */
export async function confirmBroadFolder(path: string, opts: BroadConfirmOptions): Promise<'not-broad' | 'yes' | 'no'> {
  let info;
  try { info = await window.lair.request({ kind: 'inspect-folder-scope', path }); }
  catch { return 'not-broad'; }
  if (!info.kind || info.blocked) return 'not-broad';
  const bundle = opts.purpose === 'bundle';
  const relocate = opts.purpose === 'relocate';
  const row = node('div', 'lair-folders-row');
  const text = node('span', 'lair-folders-path', info.path);
  text.title = info.path;
  row.insertAdjacentHTML('afterbegin', icon('folder', 14, 'ic-inline'));
  row.append(text);
  const notes = node('div', 'lair-folders-sub');
  const lines = [
    ...(info.holdsData ? [sidebarText('sidebar.broad.note.data')] : []),
    sidebarText('sidebar.broad.note.approval'),
    ...(bundle && opts.chats ? [sidebarText('sidebar.broad.note.chats', { n: opts.chats })] : []),
  ];
  notes.append(...lines.map(line => node('div', '', line)));
  const content = node('div', '');
  content.append(row, notes);
  const yes = await confirmDialog({
    title: sidebarText(bundle ? 'sidebar.broad.titleBundle' : relocate ? 'sidebar.broad.titleRelocate' : 'sidebar.broad.titleRegister'),
    body: sidebarText(SUMMARY_KEYS[info.kind]),
    confirmLabel: sidebarText(bundle ? 'sidebar.broad.confirmBundle' : relocate ? 'sidebar.broad.confirmRelocate' : 'sidebar.broad.confirmRegister'),
    content,
  });
  return yes ? 'yes' : 'no';
}

/**
 * If the UI missed broad scope and saving returns 'broad-scope-consent', show one fallback confirmation.
 * On 'yes', return the result of resend(). Otherwise rethrow the original error. Propagate retry errors without retrying again.
 */
export async function retryOnBroadRefusal<T>(error: unknown, path: string, opts: BroadConfirmOptions, resend: () => Promise<T>): Promise<T> {
  if (screenCodeOf(error) !== 'broad-scope-consent') throw error;
  if (await confirmBroadFolder(path, opts) !== 'yes') throw error;
  return resend();
}
