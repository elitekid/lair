import { clipboard, dialog, nativeImage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { samePath, withinPath } from '../backend/path-compare';
import { redactAttachText } from './browser/net-redact';
import { SENSITIVE_MESSAGE, sensitivePath } from '../backend/sensitive-paths';
import type { SentFrom, Snapshot, StagedFile } from '../shared/contracts';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { PATH_MAX } from '../shared/input-limits';
import { t } from '../shared/i18n/desktop-system';
import { wire, WireError } from '../shared/i18n/wire';
import type { IpcRegister } from './ipc-register';
import { ownedMessageBox } from './message-box';

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const LARGE_FILE = 100 * 1024 * 1024;
const MAX_PNG = 20 * 1024 * 1024;
// Original extension share formats and protocol 2.9 size limits. The runtime rechecks actual bytes.
export function sharedImageData(url: string): string | undefined {
  if (url.length > 5_000_000 + 32) return;
  const match = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (match && match[1]!.length <= 5_000_000) return match[1];
}

const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_DIMENSION = 16384;

type CallBackendOptions = { onFinished?: () => void; remoteBeforePost?: () => void; remote?: true; tempVisible?: true; sentFrom?: SentFrom; appAction?: true };

/**
 * Derive remote temporary visibility only from the main process origin established by the gate. Ignore device-supplied values.
 * appAction marks AI attachments from a conversation. Include appAction and sentFrom in the runtime envelope and omit remote flags for local calls.
 */
export type RemoteMark = { tempVisible?: true; appAction?: { sentFrom: SentFrom; local?: true } };

interface FileInputDependencies {
  trusted(event: IpcMainInvokeEvent): void;
  handle: IpcRegister['handle'];
  callBackend(request: unknown, options?: CallBackendOptions | (() => void)): Promise<unknown>;
  /** Resolve the requesting page's window from the registry. Return null if missing or closed. */
  windowOf(event: IpcMainInvokeEvent): BrowserWindow | null;
  isQuitting(): boolean;
  /** Convert the sender's preview tab screenshot or picker crop data URL to PNG or JPEG bytes without clipboard access. */
  browserImage(event: IpcMainInvokeEvent, source: { tabId: string } | { dataUrl: string }): Promise<Uint8Array>;
  /** Folders selected in OS dialogs this run for validating other-folder roots. */
  selectedFolders(): ReadonlySet<string>;
  /** App data directory for sensitive location checks. */
  dataDirectory: string;
}

function imageDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
    || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
    throw new Error(t('desktopSystem.fileInput.imageTooLarge'));
  }
}

/** Read only on user request. Leave text and OS file lists unread and unchanged. */
export async function clipboardPng(): Promise<Uint8Array> {
  // Electron 44's official clipboard API returns ClipboardItem in place of readImage.
  const items = await clipboard.read();
  const item = items.find(candidate => candidate.types.includes('image/png'));
  if (!item) throw new Error(t('desktopSystem.fileInput.noPng'));
  const blob = await item.getType('image/png');
  if (!(blob instanceof Blob) || blob.size === 0) throw new Error(t('desktopSystem.fileInput.empty'));
  if (blob.size > MAX_PNG) throw new Error(t('desktopSystem.fileInput.over20'));
  // Check PNG dimensions before decoding because small compressed images can expand into huge bitmaps.
  const header = Buffer.from(await blob.slice(0, 33).arrayBuffer());
  if (header.length < 33 || !header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || header.readUInt32BE(8) !== 13 || header.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error(t('desktopSystem.fileInput.pngFormat'));
  }
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  imageDimensions(width, height);
  const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()));
  if (image.isEmpty()) throw new Error(t('desktopSystem.fileInput.unreadable'));
  const actual = image.getSize(1);
  imageDimensions(actual.width, actual.height);
  if (actual.width !== width || actual.height !== height) throw new Error(t('desktopSystem.fileInput.sizeMismatch'));
  const png = image.toPNG({ scaleFactor: 1 });
  if (!png.length || png.length > MAX_PNG) throw new Error(t('desktopSystem.fileInput.pngTooBig'));
  return new Uint8Array(png);
}

/** Remote attachments share window request checks. The remote endpoint verifies the device in place of the window. */
export interface RemoteFileInputs {
  /** Attach guest uploads from host temporary paths. Record optional uploadId for one-time finalization. */
  importFiles(sessionId: unknown, paths: string[], uploadId?: string, beforeCommit?: () => void, remote?: RemoteMark): Promise<Snapshot | null>;
  attachText(sessionId: unknown, name: unknown, text: unknown, remote?: RemoteMark): Promise<Snapshot>;
  attachWorkspaceFiles(sessionId: unknown, paths: unknown, remote?: RemoteMark): Promise<Snapshot>;
  /** Accept 1–16 regular files under the selected other-folder root. The caller checks access outside the workspace first. */
  attachFolderFiles(sessionId: unknown, root: unknown, paths: unknown, remote?: RemoteMark, beforeCommit?: () => void): Promise<Snapshot | null>;
  /** Attach remote tab text through the same lock, conversation check (available) and import-text path. Return null for an indeterminate attachment ID. */
  attachBuilt(sessionId: unknown, make: (state: Snapshot) => Promise<BuiltAttachment>, remote?: RemoteMark, beforeCommit?: () => void): Promise<{ snapshot: Snapshot; attachmentId: string | null }>;
}

/** Generated text attachment with filename and Markdown body. Apply attachText name and size checks. */
export interface BuiltAttachment { name: string; text: string }
/** Attach local window tab copies to local conversations. Connected windows use the equivalent guest-mode.ts function bound to their target. */
export type BuiltAttachmentRunner = (event: IpcMainInvokeEvent, sessionId: unknown, make: (state: Snapshot) => Promise<BuiltAttachment>) => Promise<{ snapshot: Snapshot; attachmentId: string | null }>;

export function registerFileInputs(deps: FileInputDependencies): RemoteFileInputs & { attachBuiltFromWindow: BuiltAttachmentRunner } {
  let busy = false;

  // A missing event indicates a remote device. Mark the runtime envelope so it can restrict temporary conversations.
  // Include tempVisible for connections authorized to view temporary conversations.
  const originOf = (event: IpcMainInvokeEvent | null, mark?: RemoteMark): CallBackendOptions | undefined => {
    if (event) return undefined;
    const app = mark?.appAction;
    return { ...(app?.local ? {} : { remote: true as const }), ...(mark?.tempVisible ? { tempVisible: true as const } : {}),
      ...(app ? { sentFrom: app.sentFrom, appAction: true as const } : {}) };
  };

  function checkCaller(event: IpcMainInvokeEvent): BrowserWindow;
  function checkCaller(event: IpcMainInvokeEvent | null): BrowserWindow | null;
  function checkCaller(event: IpcMainInvokeEvent | null): BrowserWindow | null {
    if (event) deps.trusted(event);
    if (deps.isQuitting()) throw new WireError(wire('wireRemote.attach.quitting'), t('desktopSystem.fileInput.quitting'));
    // The remote endpoint verifies devices, so remote attachments need no host window.
    if (!event) return null;
    const owner = deps.windowOf(event);
    if (!owner || owner.isDestroyed()) throw new WireError(wire('wireRemote.attach.windowClosed'), t('desktopSystem.fileInput.windowClosed'));
    return owner;
  }

  async function available(event: IpcMainInvokeEvent | null, sessionId: string, adding: number, mark?: RemoteMark): Promise<Snapshot> {
    checkCaller(event);
    // Verification reads retain remote flags but omit the app action envelope.
    const { sentFrom: _sentFrom, appAction: _appAction, ...readOptions } = originOf(event, mark) ?? {};
    const state = await deps.callBackend({ kind: 'snapshot', sessionId }, event ? undefined : readOptions) as Snapshot;
    checkCaller(event);
    if (!state.session || state.session.id !== sessionId || state.sessionRun?.block) {
      const block = state.sessionRun?.block;
      const reason = block?.text;
      throw reason ? block?.i18n ? new WireError(block.i18n, reason) : new Error(reason) : new WireError(wire('wireRemote.attach.badSession'), t('desktopSystem.fileInput.badSession'));
    }
    if (adding > (state.sessionRun?.attachSlots ?? 0)) throw new WireError(wire('wireRemote.attach.limit16'), t('desktopSystem.fileInput.limit16', { max: ATTACHMENTS_PER_REQUEST }));
    return state;
  }

  async function exclusive<T>(event: IpcMainInvokeEvent | null, value: unknown, work: (sessionId: string) => Promise<T>): Promise<T> {
    checkCaller(event);
    if (busy) throw new WireError(wire('wireRemote.attach.busy'), t('desktopSystem.fileInput.busy'));
    if (typeof value !== 'string' || !UUID.test(value)) throw new WireError(wire('wireRemote.attach.badSession'), t('desktopSystem.fileInput.badSession'));
    busy = true;
    try { return await work(value); }
    finally { busy = false; }
  }

  /**
   * Share path validation and large-file confirmation between importPaths and staging. slots checks conversation availability. Pass null for conversation-free staging.
   * Return null if the user cancels large-file confirmation.
   */
  async function vettedPaths(event: IpcMainInvokeEvent | null, values: unknown, slots: ((count: number) => Promise<unknown>) | null, checked?: ReadonlySet<string>): Promise<string[] | null> {
    if (!Array.isArray(values) || values.length < 1 || values.length > ATTACHMENTS_PER_REQUEST
      || !values.every(path => typeof path === 'string' && path.length <= 32768 && isAbsolute(path))) {
      throw new WireError(wire('wireRemote.attach.osLimit16'), t('desktopSystem.fileInput.osLimit16', { max: ATTACHMENTS_PER_REQUEST }));
    }
    // Normalize OS-verified inputs to real paths. The backend stores copies of actual files outside the root.
    const paths = [...new Set(await Promise.all((values as string[]).map(path => realpath(path))))];
    // For previously checked scope and sensitivity, reject paths redirected through a symlink since validation.
    if (checked && paths.some(path => !checked.has(path))) throw new Error(t('desktopSystem.fileInput.folderOutside'));
    await slots?.(paths.length);
    let needsConfirmation = false;
    for (const path of paths) {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new WireError(wire('wireRemote.attach.notFile'), t('desktopSystem.fileInput.notFile'));
      }
      if (!Number.isSafeInteger(info.size) || info.size < 0) throw new WireError(wire('wireRemote.attach.sizeUnknown'), t('desktopSystem.fileInput.sizeUnknown'));
      needsConfirmation ||= info.size >= LARGE_FILE;
    }
    // The guest UI already confirmed remote files before upload.
    if (needsConfirmation && event) {
      const owner = checkCaller(event);
      const answer = await ownedMessageBox({ type: 'question', message: t('desktopSystem.fileInput.largeTitle'),
        detail: t('desktopSystem.fileInput.largeDetail'),
        buttons: [t('desktopSystem.fileInput.cancel'), t('desktopSystem.fileInput.continueImport')], defaultId: 0, cancelId: 0 }, owner);
      if (answer.response !== 1) return null;
    }
    await slots?.(paths.length);
    return paths;
  }

  async function importPaths(event: IpcMainInvokeEvent | null, sessionId: string, values: unknown, uploadId?: string, beforeCommit?: () => void, mark?: RemoteMark, checked?: ReadonlySet<string>): Promise<Snapshot | null> {
    const paths = await vettedPaths(event, values, count => available(event, sessionId, count, mark), checked);
    if (!paths) return null;
    return await deps.callBackend({ kind: 'import-files', sessionId, paths, ...(uploadId ? { uploadId } : {}) },
      event ? undefined : { ...(beforeCommit ? { remoteBeforePost: beforeCommit } : {}), ...originOf(event, mark) }) as Snapshot;
  }

  deps.handle('lair:choose-files', (event, value: unknown) => exclusive(event, value, async sessionId => {
    const state = await available(event, sessionId, 1);
    // Neutral folders for folderless chats are internal. Let the OS choose the initial picker location.
    const session = state.session!;
    const selected = await dialog.showOpenDialog(checkCaller(event), { title: t('desktopSystem.fileInput.chooseTitle'),
      ...(session.noFolder ? {} : { defaultPath: session.projectPath }), properties: ['openFile', 'multiSelections'] });
    if (selected.canceled || !selected.filePaths.length) return null;
    return importPaths(event, sessionId, selected.filePaths);
  }));

  // Preload extracts these paths from actual OS File objects. Keep them off the general request channel.
  deps.handle('lair:drop-files', (event, value: unknown, paths: unknown) =>
    exclusive(event, value, sessionId => importPaths(event, sessionId, paths)));

  // Stage files for multiple conversations. No single conversation owns them, so skip available.
  // Reuse importPaths checks. Preload extracts dropped OS File paths. Only the main process sends the stage-files envelope to the backend.
  deps.handle('lair:stage-files', (event, stageId: unknown, method: unknown, paths: unknown) => exclusive(event, stageId, async id => {
    if (method === 'paste') return await deps.callBackend({ kind: 'stage-files', stageId: id, bytes: await clipboardPng() }) as StagedFile[];
    let chosen = paths;
    if (method === 'choose') {
      const selected = await dialog.showOpenDialog(checkCaller(event), { title: t('desktopSystem.fileInput.chooseTitle'), properties: ['openFile', 'multiSelections'] });
      if (selected.canceled || !selected.filePaths.length) return null;
      chosen = selected.filePaths;
    } else if (method !== 'drop') throw new WireError(wire('wireWork.request.invalid'));
    const vetted = await vettedPaths(event, chosen, null);
    return vetted ? await deps.callBackend({ kind: 'stage-files', stageId: id, paths: vetted }) as StagedFile[] : null;
  }));

  // For renderer selections in the workspace file view, the backend accepts original references only to regular files in the conversation folder.
  const attachWorkspaceFiles = (event: IpcMainInvokeEvent | null, value: unknown, paths: unknown, mark?: RemoteMark) => exclusive(event, value, async sessionId => {
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > ATTACHMENTS_PER_REQUEST) throw new Error(t('desktopSystem.fileInput.workspaceLimit16', { max: ATTACHMENTS_PER_REQUEST }));
    if (!paths.every(path => typeof path === 'string' && path.length > 0 && path.length <= PATH_MAX)) throw new WireError(wire('wireRemote.attach.badPath'), t('desktopSystem.fileInput.workspacePathBad'));
    const state = await available(event, sessionId, paths.length, mark);
    // Resolve relative AI action paths against the conversation workspace as documented. The backend rechecks the resolved path for containment.
    const resolved = (paths as string[]).map(path => (isAbsolute(path) ? path : resolve(state.session!.projectPath, path)));
    if (resolved.some(path => path.length > PATH_MAX)) throw new WireError(wire('wireRemote.attach.badPath'), t('desktopSystem.fileInput.workspacePathBad'));
    return await deps.callBackend({ kind: 'attach-workspace-files', sessionId, paths: resolved }, originOf(event, mark)) as Snapshot;
  });
  deps.handle('lair:attach-workspace-files', (event, value: unknown, paths: unknown) => attachWorkspaceFiles(event, value, paths));

  // Other-folder selections must be regular files under root and outside sensitive locations.
  // Local manual calls require a root picked this run. AI actions use approval mode alone. Remote calls pass the main process workspace boundary gate first.
  const attachFolderFiles = (event: IpcMainInvokeEvent | null, value: unknown, root: unknown, paths: unknown, mark?: RemoteMark, beforeCommit?: () => void) => exclusive(event, value, async sessionId => {
    if (typeof root !== 'string' || root.length > 32768 || !isAbsolute(root)) throw new Error(t('desktopSystem.fileInput.folderRootBad'));
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > ATTACHMENTS_PER_REQUEST
      || !paths.every(path => typeof path === 'string' && path.length <= 32768 && isAbsolute(path))) {
      throw new Error(t('desktopSystem.fileInput.workspaceLimit16', { max: ATTACHMENTS_PER_REQUEST }));
    }
    const realRoot = await realpath(root);
    if (event) {
      const chosen = await Promise.all([...deps.selectedFolders()].map(folder => realpath(folder).catch(() => null)));
      if (!chosen.some(folder => folder !== null && samePath(folder, realRoot))) throw new Error(t('desktopSystem.fileInput.folderNotChosen'));
    }
    const real = await Promise.all((paths as string[]).map(path => realpath(path)));
    for (const path of real) {
      if (!withinPath(realRoot, path, false)) throw new Error(t('desktopSystem.fileInput.folderOutside'));
      if (sensitivePath(path, { dataDir: deps.dataDirectory })) throw new WireError(wire('wireWork.fileNote.sensitiveOpen'), SENSITIVE_MESSAGE);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new WireError(wire('wireRemote.attach.notFile'), t('desktopSystem.fileInput.notFile'));
    }
    // Use import-files to reference originals inside the workspace and store copies without source paths outside it.
    // Recheck remote device authorization just before saving, as in remote:attach-pc-files.
    return await importPaths(event, sessionId, real, undefined, beforeCommit, mark, new Set(real));
  });
  deps.handle('lair:attach-folder-files', (event, value: unknown, root: unknown, paths: unknown) => attachFolderFiles(event, value, root, paths));

  // Attach terminal output read by the renderer. The backend rechecks name and size.
  const importText = async (event: IpcMainInvokeEvent | null, sessionId: string, name: unknown, text: unknown, mark?: RemoteMark, beforeCommit?: () => void): Promise<Snapshot> => {
    if (typeof name !== 'string' || name.length > 200 || typeof text !== 'string' || !text || text.length > 1024 * 1024) throw new Error(t('desktopSystem.fileInput.badText'));
    await available(event, sessionId, 1, mark);
    // Recheck remote device authorization just before saving as in importPaths and import-files.
    return await deps.callBackend({ kind: 'import-text', sessionId, name, text: redactAttachText(text) }, // Redact before truncating to the backend limit.
      beforeCommit ? { remoteBeforePost: beforeCommit, ...originOf(event, mark) } : originOf(event, mark)) as Snapshot;
  };
  const attachText = (event: IpcMainInvokeEvent | null, value: unknown, name: unknown, text: unknown, mark?: RemoteMark) => exclusive(event, value, sessionId => importText(event, sessionId, name, text, mark));
  deps.handle('lair:attach-text', (event, value: unknown, name: unknown, text: unknown) => attachText(event, value, name, text));
  // Attach tab copies via available and import-text (src/desktop/browser/ipc.ts). Build text from a verified conversation snapshot.
  // Share implementation with RemoteFileInputs.attachBuilt. Remote calls have a null event and use mark for remote metadata.
  const attachBuilt = (event: IpcMainInvokeEvent | null, value: unknown, make: (state: Snapshot) => Promise<BuiltAttachment>, mark?: RemoteMark, beforeCommit?: () => void) => exclusive(event, value, async sessionId => {
    const state = await available(event, sessionId, 1, mark);
    const before = new Set(state.session?.pendingAttachments?.map(item => item.id) ?? []);
    const built = await make(state);
    const snapshot = await importText(event, sessionId, built.name, built.text, mark, beforeCommit);
    // Register an ID only when exactly one new attachment since the previous snapshot matches the generated filename.
    const added = (snapshot.session?.pendingAttachments ?? []).filter(item => !before.has(item.id) && item.name === built.name);
    return { snapshot, attachmentId: added.length === 1 ? added[0].id : null };
  });

  deps.handle('lair:paste-image', (event, value: unknown) => exclusive(event, value, async sessionId => {
    await available(event, sessionId, 1);
    const bytes = await clipboardPng();
    await available(event, sessionId, 1);
    return await deps.callBackend({ kind: 'import-image', sessionId, bytes }) as Snapshot;
  }));
  // Attach preview captures and picker crops through the same validation and import-image path as pasted images.
  deps.handle('lair:browser-attach-image', (event, value: unknown, source: unknown) => exclusive(event, value, async sessionId => {
    const item = source as { tabId?: unknown; dataUrl?: unknown; name?: unknown } | null;
    // Reject nonstring attachment names. The backend rechecks the browser-…png format.
    if (item?.name !== undefined && typeof item.name !== 'string') throw new Error(t('desktopSystem.fileInput.badImageName'));
    const name = typeof item?.name === 'string' ? item.name : undefined;
    const request = typeof item?.tabId === 'string' ? { tabId: item.tabId } : typeof item?.dataUrl === 'string' ? { dataUrl: item.dataUrl } : null;
    if (!request) throw new Error(t('desktopSystem.fileInput.badBrowserImage'));
    await available(event, sessionId, 1);
    // Extension images share conversation and attachment count checks. The runtime verifies the original format against header bytes.
    const shared = 'dataUrl' in request && request.dataUrl && name?.startsWith('browser-share.')
      ? sharedImageData(request.dataUrl) : undefined;
    const bytes = shared ? new Uint8Array(Buffer.from(shared, 'base64')) : await deps.browserImage(event, request);
    await available(event, sessionId, 1);
    return await deps.callBackend({ kind: 'import-image', sessionId, bytes, ...(name ? { name } : {}) }) as Snapshot;
  }));
  return {
    importFiles: (sessionId, paths, uploadId, beforeCommit, remote) => exclusive(null, sessionId, id => importPaths(null, id, paths, uploadId, beforeCommit, remote)),
    attachText: (sessionId, name, text, remote) => attachText(null, sessionId, name, text, remote),
    attachWorkspaceFiles: (sessionId, paths, remote) => attachWorkspaceFiles(null, sessionId, paths, remote),
    attachFolderFiles: (sessionId, root, paths, remote, beforeCommit) => attachFolderFiles(null, sessionId, root, paths, remote, beforeCommit),
    attachBuilt: (sessionId, make, remote, beforeCommit) => attachBuilt(null, sessionId, make, remote, beforeCommit),
    attachBuiltFromWindow: (event, sessionId, make) => attachBuilt(event, sessionId, make),
  };
}
