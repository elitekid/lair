// Shared trust prompt for registering folders outside the app workspace. Keep projects.ts and project-relocate.ts independent.
// Avoid importing projects.ts or project-relocate.ts here.
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { confirmDialog } from './modals.js';
import { insideFolder } from './project-paths.js';
import { app } from './state.js';

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;

/** Whether a path is outside the app workspace. Return false if no workspace is configured yet. */
export function outsideRoot(path: string): boolean {
  const root = app.snapshot?.workspace.path;
  return Boolean(root) && !insideFolder(path, root!);
}

/** Ask whether to trust and register an external folder. Use identical wording for adding projects and linking folders. */
export async function confirmTrust(path: string, keepView = false, purpose: 'register' | 'relocate' = 'register'): Promise<boolean> {
  const relocate = purpose === 'relocate';
  const body = sidebarText(relocate ? 'sidebar.projects.trust.bodyRelocate' : 'sidebar.projects.trust.body', { name: baseName(path), path });
  return confirmDialog({ title: sidebarText(relocate ? 'sidebar.projects.trust.titleRelocate' : 'sidebar.projects.trust.title'),
    body: keepView ? `${body}\n\n${sidebarText('sidebar.projects.trust.keepView')}` : body,
    confirmLabel: sidebarText(relocate ? 'sidebar.projects.trust.confirmRelocate' : 'sidebar.projects.trust.confirm') });
}
