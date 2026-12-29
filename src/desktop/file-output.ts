import { app, dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { assertNotSource, expectedOf, SAVE_SETTLED_CODES, saveBytes } from '../backend/save-commit';
import type { FileExport, FileInfo } from '../shared/contracts';
import { t } from '../shared/i18n/desktop-system';
import { wire, WireError, wireLocal, wireOf } from '../shared/i18n/wire';
import type { SaveTarget } from '../shared/save-target';
import { EXPORT_PENDING_CODE } from './backend-link';
import type { IpcRegister } from './ipc-register';

interface FileOutputDependencies {
  trusted(event: IpcMainInvokeEvent): void;
  handle: IpcRegister['handle'];
  callBackend(request: unknown, options?: { onFinished?: () => void; remote?: true }): Promise<unknown>;
  /** Resolve the requesting page's window from the registry. Return null if absent or closed. */
  windowOf(event: IpcMainInvokeEvent): BrowserWindow | null;
  isClosing(): boolean;
}

/** Save dialog destination and commit mode. save-commit follows target. */
export interface PickedFile { path: string; target: SaveTarget }

/** Return the current destination file or undefined if missing. Reject symlinks and nonregular files. */
async function existingFile(path: string): Promise<BigIntStats | undefined> {
  let info: BigIntStats;
  try { info = await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(t('desktopSystem.output.notFile'));
  return info;
}

/**
 * Resolve the native save dialog's selected directory to its real path. Return nothing on cancellation. Use create for new names or replace with the selected regular file identity.
 * Reject directories, links and special files. Rely on Windows and macOS replacement prompts. Confirm once in the app on Linux where the dialog may omit it.
 * save-commit checks intervening changes and finalizes writes. Guest copy saves and exports follow the same rules.
 */
export async function pickNewFile(owner: BrowserWindow | null, options: Electron.SaveDialogOptions, stillOk: () => void = () => undefined): Promise<PickedFile | null> {
  const selected = owner && !owner.isDestroyed() ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
  if (selected.canceled) return null;
  stillOk();
  const path = selected.filePath;
  if (typeof path !== 'string' || !path || path.length > 32768 || path.includes('\0') || !isAbsolute(path)
    || basename(path) === '.' || basename(path) === '..' || dirname(path) === path) {
    throw new Error(t('desktopSystem.output.pickAgain'));
  }
  const destination = join(await realpath(dirname(path)), basename(path));
  if (destination.length > 32768) throw new Error(t('desktopSystem.output.pathTooLong'));
  const existing = await existingFile(destination);
  if (existing && process.platform === 'linux') {
    const ask = { type: 'question' as const, message: t('desktopSystem.output.replaceAsk', { name: basename(destination) }), detail: t('desktopSystem.output.replaceDetail'),
      buttons: [t('desktopSystem.output.replaceCancel'), t('desktopSystem.output.replaceButton')], defaultId: 0, cancelId: 0, noLink: true };
    const answer = owner && !owner.isDestroyed() ? await dialog.showMessageBox(owner, ask) : await dialog.showMessageBox(ask);
    // Pass the identity observed before confirmation. save-commit rejects changes made during the prompt.
    if (answer.response !== 1) return null;
  }
  stillOk();
  return { path: destination, target: existing ? { mode: 'replace', expected: expectedOf(existing) } : { mode: 'create' } };
}

/**
 * AI destinations for app.save-*, export-*, note-export, delegation-export and browser-pdf.
 * Accept a destination path in place of a dialog and return the same PickedFile as manual pickNewFile.
 * Require an absolute local path with an existing parent. Always create and reject existing names.
 */
export async function aiDestination(value: unknown): Promise<PickedFile> {
  if (typeof value !== 'string' || !value || value.length > 32768 || value.includes('\0') || !isAbsolute(value) || /[\\/]$/.test(value)
    || basename(value) === '.' || basename(value) === '..' || dirname(value) === value) throw new WireError(wire('wireRemote.app.destinationInvalid'));
  let parent: string;
  try {
    parent = await realpath(dirname(value));
    if (!(await stat(parent)).isDirectory()) throw new WireError(wire('wireRemote.app.destinationNoParent'));
  } catch (error) {
    if (error instanceof WireError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WireError(wire('wireRemote.app.destinationNoParent'));
    throw error;
  }
  const path = join(parent, basename(value));
  if (path.length > 32768) throw new WireError(wire('wireRemote.app.destinationInvalid'));
  try {
    await lstat(path);
    throw new WireError(wire('wireRemote.app.destinationExists'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { path, target: { mode: 'create' } };
}

/** Accept only native picker destinations. The backend finalizes exclusive creation. */
export function registerFileOutput(deps: FileOutputDependencies): { isBusy(): boolean; saveToFolder(request: Record<string, unknown>, folder: string, name: string, label: string, remote?: boolean): Promise<FileExport>;
  saveForAi(request: Record<string, unknown>): Promise<FileExport> } {
  let busy = false;

  function checkCaller(event: IpcMainInvokeEvent): BrowserWindow {
    deps.trusted(event);
    if (deps.isClosing()) throw new Error(t('desktopSystem.output.closing'));
    const owner = deps.windowOf(event);
    if (!owner || owner.isDestroyed()) throw new Error(t('desktopSystem.output.windowClosed'));
    return owner;
  }

  const chooseNewFile = (event: IpcMainInvokeEvent, options: Electron.SaveDialogOptions) => pickNewFile(checkCaller(event), options, () => { checkCaller(event); });

  /** Request a backend write and verify path, size and hash. After timeout keep the save active until the actual reply or runtime exit. */
  async function writeTo(request: Record<string, unknown>, picked: PickedFile, label: string, release: () => void, remote = false): Promise<FileExport> {
    try {
      const result = await deps.callBackend({ ...request, destination: picked.path, saveTarget: picked.target }, { onFinished: release, ...(remote ? { remote: true as const } : {}) }) as FileExport;
      if (!result || result.path !== picked.path || !Number.isSafeInteger(result.size) || result.size < 0
        || typeof result.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(result.sha256)) {
        throw new Error(t('desktopSystem.output.resultUnverified'));
      }
      return result;
    } catch (error) {
      // For uncertain save outcomes (code), retain the save until a reply or runtime exit.
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== EXPORT_PENDING_CODE) release();
      // Preserve known save errors including code and i18n fields. Wrapping pre-write rejections would suggest an uncertain outcome.
      if (typeof code === 'string' && SAVE_SETTLED_CODES.has(code)) throw error;
      // Resolve backend localization keys in the UI language before wrapping strips i18n fields.
      const reason = error instanceof Error ? error.message : String(error);
      const keyed = wireOf(error);
      throw Object.assign(new Error(t('desktopSystem.output.completionUnverified', { label, message: keyed ? wireLocal(keyed, reason) : reason })),
        (error as { unconfirmed?: unknown } | null)?.unconfirmed === true ? { unconfirmed: true } : {});
    }
  }

  // Optional file type and size for result cards. Return null on any failure.
  deps.handle('lair:file-info', async (event, target: unknown): Promise<FileInfo | null> => {
    checkCaller(event);
    try { return await deps.callBackend({ kind: 'file-info', target }) as FileInfo; } catch { return null; }
  });

  deps.handle('lair:save-file-copy', async (event, target: unknown): Promise<FileExport | null> => {
    checkCaller(event);
    if (busy) throw new Error(t('desktopSystem.output.busyCopy'));
    busy = true;
    let awaitingExport = false;
    try {
      const info = await deps.callBackend({ kind: 'file-info', target }) as FileInfo;
      if (!info || typeof info.name !== 'string' || typeof info.path !== 'string' || !isAbsolute(info.path)
        || !Number.isSafeInteger(info.size) || info.size < 0) throw new Error(t('desktopSystem.output.fileInfoUnknown'));
      const name = basename(info.name).replace(/[\\/\u0000-\u001f\u007f:]/g, '_');
      const destination = await chooseNewFile(event, {
        title: t('desktopSystem.output.copyTitle'), buttonLabel: t('desktopSystem.output.copyButton'),
        defaultPath: join(app.getPath('downloads'), !name || name === '.' || name === '..' ? 'lair-copy' : name),
        message: t('desktopSystem.output.replaceNote'),
      });
      if (!destination) return null;
      awaitingExport = true;
      return await writeTo({ kind: 'export-file', target }, destination, t('desktopSystem.output.copyButton'), () => { awaitingExport = false; busy = false; });
    } finally {
      if (!awaitingExport) busy = false;
    }
  });

  /**
   * Save a copy of a result version on desktop only. Exclude remote requests.
   * The main process receives up to 20 MiB of version data from the backend and uses the normal copy dialog and save-commit. Exclude the current work file.
   */
  deps.handle('lair:save-version-copy', async (event, folder: unknown, path: unknown, id: unknown): Promise<FileExport | null> => {
    checkCaller(event);
    if (busy) throw new Error(t('desktopSystem.output.busyCopy'));
    if (typeof folder !== 'string' || typeof path !== 'string' || typeof id !== 'string') throw new Error(t('desktopSystem.output.versionUnknown'));
    busy = true;
    try {
      const found = await deps.callBackend({ kind: 'read-version-bytes', folder, path, versionId: id }) as { name?: unknown; bytes?: unknown };
      if (!found || typeof found.name !== 'string' || !(found.bytes instanceof Uint8Array) || found.bytes.byteLength > 20 * 1024 * 1024) throw new Error(t('desktopSystem.output.versionContent'));
      const bytes = found.bytes;
      const name = basename(found.name).replace(/[\\/\u0000-\u001f\u007f:]/g, '_');
      const destination = await chooseNewFile(event, {
        title: t('desktopSystem.output.versionTitle'), buttonLabel: t('desktopSystem.output.copyButton'),
        defaultPath: join(app.getPath('downloads'), !name || name === '.' || name === '..' ? 'lair-version-copy' : name),
        message: t('desktopSystem.output.replaceNote'),
      });
      if (!destination) return null;
      // Reject the current work file after resolving links to avoid overwriting the original.
      const work = await stat(resolve(folder, path), { bigint: true }).catch(() => undefined);
      if (work) {
        try { assertNotSource(destination.target, work); }
        catch { throw new Error(t('desktopSystem.output.versionSelf')); }
      }
      await saveBytes(destination.path, bytes, destination.target);
      return { path: destination.path, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
    } finally { busy = false; }
  });

  // Export conversations under the same rules as saving copies.
  deps.handle('lair:export-session', async (event, sessionId: unknown): Promise<FileExport | null> => {
    checkCaller(event);
    if (busy) throw new Error(t('desktopSystem.output.busySave'));
    busy = true;
    let awaitingExport = false;
    try {
      const info = await deps.callBackend({ kind: 'session-export-info', sessionId }) as { name?: unknown };
      const name = typeof info?.name === 'string' ? basename(info.name).replace(/[\\/\u0000-\u001f\u007f:]/g, '_') : '';
      const destination = await chooseNewFile(event, {
        title: t('desktopSystem.output.exportTitle'), buttonLabel: t('desktopSystem.output.exportButton'),
        defaultPath: join(app.getPath('downloads'), !name || name === '.' || name === '..' ? 'lair-conversation.md' : name),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
        message: t('desktopSystem.output.exportMessage'),
      });
      if (!destination) return null;
      awaitingExport = true;
      return await writeTo({ kind: 'export-session', sessionId }, destination, t('desktopSystem.output.exportTitle'), () => { awaitingExport = false; busy = false; });
    } finally {
      if (!awaitingExport) busy = false;
    }
  });
  // Save delegation results under conversation export rules with a backend-provided default name.
  deps.handle('lair:delegation-export', async (event, sessionId: unknown, delegationId: unknown): Promise<FileExport | null> => {
    checkCaller(event);
    if (busy) throw new Error(t('desktopSystem.output.busySave'));
    busy = true;
    let awaitingExport = false;
    try {
      const info = await deps.callBackend({ kind: 'delegation-export-info', sessionId, delegationId }) as { name?: unknown };
      const name = typeof info?.name === 'string' ? basename(info.name).replace(/[\\/\u0000-\u001f\u007f:]/g, '_') : '';
      const destination = await chooseNewFile(event, {
        title: t('desktopSystem.output.delegationExportTitle'), buttonLabel: t('desktopSystem.output.exportButton'),
        defaultPath: join(app.getPath('downloads'), !name || name === '.' || name === '..' ? 'lair-delegation.md' : name),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
        message: t('desktopSystem.output.delegationExportMessage'),
      });
      if (!destination) return null;
      awaitingExport = true;
      return await writeTo({ kind: 'export-delegation', sessionId, delegationId }, destination, t('desktopSystem.output.delegationExportTitle'), () => { awaitingExport = false; busy = false; });
    } finally {
      if (!awaitingExport) busy = false;
    }
  });
  // Export notes under conversation export rules.
  deps.handle('lair:note-export', async (event, id: unknown): Promise<FileExport | null> => {
    checkCaller(event);
    if (busy) throw new Error(t('desktopSystem.output.busySave'));
    busy = true;
    let awaitingExport = false;
    try {
      const info = await deps.callBackend({ kind: 'note-export-info', id }) as { name?: unknown };
      const name = typeof info?.name === 'string' ? basename(info.name).replace(/[\\/\u0000-\u001f\u007f:]/g, '_') : '';
      const destination = await chooseNewFile(event, {
        title: t('desktopSystem.output.noteExportTitle'), buttonLabel: t('desktopSystem.output.exportButton'),
        defaultPath: join(app.getPath('downloads'), !name || name === '.' || name === '..' ? 'lair-note.md' : name),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
        message: t('desktopSystem.output.noteExportMessage'),
      });
      if (!destination) return null;
      awaitingExport = true;
      return await writeTo({ kind: 'export-note', id }, destination, t('desktopSystem.output.noteExportTitle'), () => { awaitingExport = false; busy = false; });
    } finally {
      if (!awaitingExport) busy = false;
    }
  });
  // Save runtime-generated diagnostic text by ID without overwriting existing files.
  deps.handle('lair:save-diagnostics', async (event, id: unknown): Promise<FileExport | null> => {
    checkCaller(event);
    if (busy) throw new Error(t('desktopSystem.output.busySave'));
    if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new Error(t('desktopSystem.output.diagRetry'));
    busy = true;
    let awaitingExport = false;
    try {
      const now = new Date();
      const pad = (value: number) => String(value).padStart(2, '0');
      const name = `lair-diagnostics-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.md`;
      const destination = await chooseNewFile(event, {
        title: t('desktopSystem.output.diagTitle'), buttonLabel: t('desktopSystem.output.diagButton'), defaultPath: join(app.getPath('downloads'), name),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
        message: t('desktopSystem.output.diagMessage'),
      });
      if (!destination) return null;
      awaitingExport = true;
      return await writeTo({ kind: 'save-diagnostics', diagnosticsId: id }, destination, t('desktopSystem.output.diagTitle'), () => { awaitingExport = false; busy = false; });
    } finally {
      if (!awaitingExport) busy = false;
    }
  });
  /**
   * Create a new file in a host directory selected remotely for saving.
   * Accept directory and name directly. Reject collisions and let the runtime finalize exclusive creation.
   */
  async function saveToFolder(request: Record<string, unknown>, folder: string, name: string, label: string, remote = false): Promise<FileExport> {
    if (deps.isClosing()) throw new WireError(wire('wireRemote.save.closing'), '앱 종료를 준비하고 있어. 돌아온 뒤 저장해 줘.');
    if (busy) throw new WireError(wire('wireRemote.save.busy'), '진행 중인 저장을 먼저 확인해 줘.');
    const clean = basename(name).replace(/[\\/\u0000-\u001f\u007f:]/g, '_');
    if (!clean || clean === '.' || clean === '..' || clean.length > 200) throw new WireError(wire('wireRemote.save.nameInvalid'), '저장할 파일 이름을 확인해 줘.');
    busy = true;
    let awaitingExport = false;
    try {
      const destination = join(await realpath(folder), clean);
      try {
        await lstat(destination);
        throw new WireError(wire('wireRemote.save.exists'), '고른 폴더에 같은 이름의 파일이나 폴더가 이미 있어. 덮어쓰지 않으니 다른 이름으로 저장해 줘.');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      awaitingExport = true;
      return await writeTo(request, { path: destination, target: { mode: 'create' } }, label, () => { awaitingExport = false; busy = false; }, remote);
    } finally {
      if (!awaitingExport) busy = false;
    }
  }
  /**
   * AI saves (save-file-copy, save-version-copy, export-session, note-export, delegation-export and save-diagnostics) take destination directly.
   * Share writeTo (exclusive backend creation), saveBytes and busy with manual saves. Allow one write at a time without overwriting.
   * The app-setting-actions caller supplies the default conversation ID.
   */
  async function saveForAi(request: Record<string, unknown>): Promise<FileExport> {
    if (deps.isClosing()) throw new WireError(wire('wireRemote.save.closing'));
    if (busy) throw new WireError(wire('wireRemote.save.busy'));
    busy = true;
    let awaitingExport = false;
    const release = () => { awaitingExport = false; busy = false; };
    const text = (field: string): string => {
      const value = request[field];
      if (typeof value !== 'string' || !value) throw new WireError(wire('wireRemote.app.outputArgInvalid', { field }));
      return value;
    };
    try {
      const picked = await aiDestination(request.destination);
      switch (request.kind) {
        case 'save-file-copy':
          awaitingExport = true;
          return await writeTo({ kind: 'export-file', target: request.target }, picked, t('desktopSystem.output.copyButton'), release);
        case 'save-version-copy': {
          const found = await deps.callBackend({ kind: 'read-version-bytes', folder: text('folder'), path: text('path'), versionId: text('versionId') }) as { bytes?: unknown };
          if (!found || !(found.bytes instanceof Uint8Array) || found.bytes.byteLength > 20 * 1024 * 1024) throw new Error(t('desktopSystem.output.versionContent'));
          await saveBytes(picked.path, found.bytes, picked.target);
          return { path: picked.path, size: found.bytes.byteLength, sha256: createHash('sha256').update(found.bytes).digest('hex') };
        }
        // Set awaitingExport after text argument validation. finally releases busy on validation exceptions.
        case 'export-session': {
          const sessionId = text('sessionId');
          awaitingExport = true;
          return await writeTo({ kind: 'export-session', sessionId }, picked, t('desktopSystem.output.exportTitle'), release);
        }
        case 'note-export': {
          const id = text('id');
          awaitingExport = true;
          return await writeTo({ kind: 'export-note', id }, picked, t('desktopSystem.output.noteExportTitle'), release);
        }
        case 'delegation-export': {
          const sessionId = text('sessionId');
          const delegationId = text('delegationId');
          awaitingExport = true;
          return await writeTo({ kind: 'export-delegation', sessionId, delegationId }, picked, t('desktopSystem.output.delegationExportTitle'), release);
        }
        case 'save-diagnostics': {
          // Without an ID, build diagnostics with default items and save by the resulting ID as in the AI build-diagnostics path.
          const id = typeof request.id === 'string' && request.id ? request.id : ((await deps.callBackend({ kind: 'build-diagnostics', forAi: true })) as { id?: unknown }).id;
          if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw new WireError(wire('wireRemote.app.outputArgInvalid', { field: 'id' }));
          awaitingExport = true;
          return await writeTo({ kind: 'save-diagnostics', diagnosticsId: id }, picked, t('desktopSystem.output.diagTitle'), release);
        }
        default: throw new WireError(wire('wireRemote.app.remoteUnknownAction'));
      }
    } finally {
      if (!awaitingExport) busy = false;
    }
  }
  return { isBusy: () => busy, saveToFolder, saveForAi };
}
