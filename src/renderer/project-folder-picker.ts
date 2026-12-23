/**
 * Folder picker sheet.
 * List registered project folders first. The final computer picker option opens the OS or host chooser for other folders.
 */
import type { HostPickPurpose } from '../shared/contracts.js';
import { t } from '../shared/i18n/sidebar.js';
import { chooseFolder } from './host-folder.js';
import { showSheet, type SheetRow } from './modals.js';
import { app } from './state.js';

/** noFolder indicates an empty path selected via No folder, available only for new conversations. */
export interface KnownFolderPick { path: string; projectId?: string; known: boolean; noFolder?: true }

/** noFolderRow prepends No folder. noFolderCurrent marks that choice as selected for display. */
interface Options { heading?: string; hint?: string; workspaceRow?: boolean; currentPath?: string; bundleFor?: string; noFolderRow?: boolean; noFolderCurrent?: boolean }

const trimSeparators = (path: string): string => path.replace(/[\\/]+$/, '');

/** Check equality or nesting at slash or backslash boundaries for dimming only. The backend performs final validation. */
function overlaps(a: string, b: string): boolean {
  const left = trimSeparators(a), right = trimSeparators(b);
  if (!left || !right) return false;
  const inside = (outer: string, inner: string) => inner === outer || (inner.startsWith(outer) && /[\\/]/.test(inner.charAt(outer.length)));
  return inside(left, right) || inside(right, left);
}

export function chooseKnownFolder(purpose: HostPickPurpose, options: Options = {}): Promise<KnownFolderPick | null> {
  const { heading, hint } = options;
  const pickOnComputer = async (): Promise<KnownFolderPick | null> => {
    const path = await chooseFolder(purpose, heading, hint);
    return path ? { path, known: false } : null;
  };
  const projects = app.snapshot?.projects ?? [];
  // Show the list even without projects when the No folder row is enabled.
  if (!projects.length && !options.noFolderRow) return pickOnComputer();

  const bundleTarget = options.bundleFor ? projects.find(project => project.id === options.bundleFor) : undefined;
  const status = app.snapshot?.folderStatus;
  return new Promise<KnownFolderPick | null>((resolve, reject) => {
    let settled = false;
    const settle = (value: KnownFolderPick | null) => { if (settled) return; settled = true; resolve(value); };
    // Forward computer picker failures to the caller's error handling instead of treating them as cancellation.
    const fail = (reason: unknown) => { if (settled) return; settled = true; reject(reason); };
    const rows: SheetRow[] = options.noFolderRow
      ? [{ label: t('sidebar.folderPick.noFolder'), current: options.noFolderCurrent === true, run: () => settle({ path: '', known: true, noFolder: true }) }]
      : [];
    rows.push(...projects.map(project => {
      let reason = status?.[project.path]?.missing ? t('sidebar.folderPick.missing') : '';
      if (bundleTarget) {
        if (project.id === bundleTarget.id) reason = t('sidebar.folderPick.self');
        else if (overlaps(project.path, bundleTarget.path)) reason = t('sidebar.folderPick.overlapMain');
        else if ((bundleTarget.folders ?? []).some(folder => overlaps(project.path, folder.path))) reason = t('sidebar.folderPick.overlapBundled');
      }
      return {
        label: project.name, detail: project.path, iconName: 'folder', current: project.path === options.currentPath,
        ...(reason ? { disabled: true, title: reason } : {}),
        run: () => settle({ path: project.path, projectId: project.id, known: true }),
      };
    }));
    const workspacePath = app.snapshot?.workspace?.path;
    if (options.workspaceRow && workspacePath) {
      rows.push({
        label: t('sidebar.folderPick.workspace'), detail: workspacePath, iconName: 'folder', current: workspacePath === options.currentPath,
        run: () => settle({ path: workspacePath, known: true }),
      });
    }
    const title = bundleTarget ? t('sidebar.folderPick.titleAdd', { name: bundleTarget.name }) : t('sidebar.folderPick.title');
    showSheet(title, rows,
      { label: t('sidebar.folderPick.pc'), run: () => { void pickOnComputer().then(settle, fail); } },
      () => settle(null));
  });
}
