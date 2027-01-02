import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { t } from '../shared/i18n/desktop';
import { SOURCE_PICK_MAX } from '../shared/document-limits';
import { ARCHIVE_FILE_EXTENSIONS } from '../host/remote-channels/files';
import { ownedMessageBox } from './message-box';
import type { IpcRegister } from './ipc-register';

export interface FilePickDeps {
  handle: IpcRegister['handle'];
  /** Resolve the requesting page's window from the registry, or undefined if missing. */
  windowOf(event: IpcMainInvokeEvent): BrowserWindow | undefined | null;
  /** Resolve OS picker paths to real paths. Throw pickedPathMissing for missing locations. */
  pickedRealPath(path: string): string;
  /** Error class thrown by pickedRealPath for missing locations. */
  PickedPathMissing: new (...args: never[]) => Error;
  /** Record real paths of user-selected directories. */
  selectedFolders: Set<string>;
}

/** Multi-file IPC pickers for project sources (lair:choose-source-files) and archives (lair:choose-archive-files). Return paths only. The runtime reads and copies files. */
export function registerFilePicks(deps: FilePickDeps): void {
  // Receive the requesting page's parent window fixed at call time.
  const warnMissing = async (error: unknown, owner: BrowserWindow | undefined | null): Promise<null> => {
    if (!(error instanceof deps.PickedPathMissing)) throw error;
    await ownedMessageBox({ type: 'warning', buttons: [t('desktop.dialog.ok')], message: error.message }, owner);
    return null;
  };
  // Pick one folder. Use a separate title when browsing other folders without setting the workspace.
  // For folder-root explain and cancel symlink selections here because real path resolution would bypass backend rejection.
  deps.handle('lair:choose-folder', async (event, purpose: unknown) => {
    const owner = deps.windowOf(event);
    const chosen = await dialog.showOpenDialog(owner!, { title: t(purpose === 'browse' ? 'desktop.pick.browseFolder' : 'desktop.pick.workFolder'), properties: ['openDirectory'] });
    if (chosen.canceled || !chosen.filePaths[0]) return null;
    // Explain missing paths here and return cancellation for consistent handling across views.
    let directory: string;
    try {
      directory = deps.pickedRealPath(chosen.filePaths[0]);
      if (purpose === 'folder-root' && directory !== chosen.filePaths[0]) throw new deps.PickedPathMissing(t('desktop.pick.linked', { path: chosen.filePaths[0] }) as never);
    } catch (error) { return warnMissing(error, owner); }
    deps.selectedFolders.add(directory);
    return directory;
  });
  // Allow multiple project sources supported by document processing. Return paths only for runtime reading and copying.
  deps.handle('lair:choose-source-files', async event => {
    const owner = deps.windowOf(event);
    const chosen = await dialog.showOpenDialog(owner!, { title: t('desktop.pick.projectFiles'), properties: ['openFile', 'multiSelections'],
      filters: [{ name: t('desktop.pick.filterDocs'), extensions: ['pdf', 'docx', 'xlsx', 'csv', 'tsv', 'txt', 'md', 'markdown', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'] }, { name: t('desktop.pick.filterAll'), extensions: ['*'] }] });
    if (chosen.canceled || !chosen.filePaths.length) return null;
    try { return chosen.filePaths.slice(0, SOURCE_PICK_MAX).map(deps.pickedRealPath); }
    catch (error) { return warnMissing(error, owner); }
  });
  // Allow multiple Markdown, text and zip archive files. Return paths only for the backend to read.
  deps.handle('lair:choose-archive-files', async event => {
    const owner = deps.windowOf(event);
    const chosen = await dialog.showOpenDialog(owner!, { title: t('desktop.pick.archiveFiles'), properties: ['openFile', 'multiSelections'],
      filters: [{ name: t('desktop.pick.filterArchive'), extensions: [...ARCHIVE_FILE_EXTENSIONS] }, { name: t('desktop.pick.filterAll'), extensions: ['*'] }] });
    if (chosen.canceled || !chosen.filePaths.length) return null;
    try { return chosen.filePaths.map(deps.pickedRealPath); } // Let the backend reject excess with too-many-files without truncation.
    catch (error) { return warnMissing(error, owner); }
  });
  // Pick one engine executable path for settings. Allow browsing inside macOS app bundles.
  // purpose 'model-file' picks a .gguf for the app's local models instead.
  deps.handle('lair:choose-engine-binary', async (event, purpose: unknown) => {
    if (purpose === 'model-file') {
      const picked = await dialog.showOpenDialog(deps.windowOf(event)!, { title: t('desktop.pick.modelFile'), properties: ['openFile'], filters: [{ name: 'GGUF', extensions: ['gguf'] }] });
      return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
    }
    const properties: Electron.OpenDialogOptions['properties'] = ['openFile', 'showHiddenFiles', 'noResolveAliases'];
    if (process.platform === 'darwin') properties.push('treatPackageAsDirectory');
    const chosen = await dialog.showOpenDialog(deps.windowOf(event)!, { title: t('desktop.pick.engineBinary'), properties });
    if (chosen.canceled || !chosen.filePaths[0]) return null;
    return chosen.filePaths[0];
  });
}
