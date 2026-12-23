import type { ChangesResult } from '../shared/contracts';
import { t } from '../shared/i18n/desktop';
import { listEditors, openInEditor } from './editors';
import type { IpcRegister } from './ipc-register';

// IPC handlers for listing and opening external editors.
interface EditorIpcDependencies {
  handle: IpcRegister['handle'];
  /** Runtime path verification call. */
  callBackend(request: unknown): Promise<unknown>;
}

export function registerEditorIpc(deps: EditorIpcDependencies): void {
  // Open only paths verified by the runtime to be inside the opened folder.
  deps.handle('lair:editors', () => listEditors());
  deps.handle('lair:open-in-editor', async (_event, request: unknown) => {
    const v = request !== null && typeof request === 'object' ? request as Record<string, unknown> : {};
    if (typeof v.folder !== 'string' || typeof v.path !== 'string' || typeof v.editor !== 'string'
      || (v.line !== undefined && (typeof v.line !== 'number' || !Number.isInteger(v.line)))) throw new Error(t('desktop.editor.fileUnknown'));
    // For source 'path', the backend checks the absolute path's real location, regular file status and sensitivity.
    const located = v.source === 'path' ? await deps.callBackend({ kind: 'locate-path', path: v.path }) as { abs?: string }
      : await deps.callBackend(v.source === 'files' ? { kind: 'project-files', action: { kind: 'locate', folder: v.folder, path: v.path } }
        : { kind: 'changes', action: { kind: 'locate', folder: v.folder, path: v.path } }) as ChangesResult;
    if (!located.abs) throw new Error(t('desktop.editor.fileMissing'));
    await openInEditor(located.abs, v.editor, v.line as number | undefined);
  });
}
