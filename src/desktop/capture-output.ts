import { app, clipboard, ClipboardItem, nativeImage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { saveBytes } from '../backend/save-commit';
import { t } from '../shared/i18n/desktop';
import { t as systemText } from '../shared/i18n/desktop-system';
import { WireError, wire } from '../shared/i18n/wire';
import { aiDestination, pickNewFile } from './file-output';
import type { IpcRegister } from './ipc-register';

// Copy and save browser evidence captures.
// Validate IDs as for browser-capture and retain the original dataUrl only during this call. The runtime repeats validation.

interface CaptureOutputDependencies {
  handle: IpcRegister['handle'];
  isQuitting(): boolean;
  /** Request the original dataUrl via browser-capture. */
  callBackend(request: unknown): Promise<unknown>;
  /** Requesting page's window, or null if absent or closing. */
  windowOf(event: IpcMainInvokeEvent): BrowserWindow | null;
  /** Is another file export using the save dialog? */
  fileOutputBusy(): boolean;
}

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const SAVE_MAX_BYTES = 20 * 1024 * 1024;

/** app.copy-capture and app.save-capture share these functions and supply destination for dialog-free saves. */
export interface CaptureOutputAi {
  /** Copy an image to the clipboard. Return false for unreadable or non-image captures. */
  copy(value: unknown): Promise<boolean>;
  /** Create a new file at destination without overwriting. Finalize via saveBytes as for manual saves. */
  saveTo(value: unknown, destination: unknown): Promise<{ path: string; size: number; sha256: string }>;
}

export function registerCaptureOutput(deps: CaptureOutputDependencies): CaptureOutputAi {
  const captureRef = (value: unknown): { sessionId: string; turnId: string; captureId: string } => {
    const ref = value as { sessionId?: unknown; turnId?: unknown; captureId?: unknown } | null;
    if (!ref || typeof ref.sessionId !== 'string' || !UUID.test(ref.sessionId) || typeof ref.turnId !== 'string' || !UUID.test(ref.turnId)
      || typeof ref.captureId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(ref.captureId)) throw new Error(t('desktop.draft.unknown'));
    return { sessionId: ref.sessionId, turnId: ref.turnId, captureId: ref.captureId };
  };
  const captureDataUrl = async (ref: { sessionId: string; turnId: string; captureId: string }): Promise<string | null> => {
    const result = await deps.callBackend({ kind: 'browser-capture', ...ref }) as { dataUrl?: unknown } | null;
    return typeof result?.dataUrl === 'string' && result.dataUrl.startsWith('data:image/') ? result.dataUrl : null;
  };
  /** Original capture bytes (up to 20 MiB). Throw on unreadable or empty data. */
  const captureBytes = async (ref: { sessionId: string; turnId: string; captureId: string }): Promise<Buffer> => {
    const dataUrl = await captureDataUrl(ref);
    const marker = dataUrl ? dataUrl.indexOf(';base64,') : -1;
    if (!dataUrl || marker < 0) throw new Error(systemText('desktopSystem.output.fileInfoUnknown'));
    const bytes = Buffer.from(dataUrl.slice(marker + 8), 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength > SAVE_MAX_BYTES) throw new Error(systemText('desktopSystem.output.fileInfoUnknown'));
    return bytes;
  };
  const copyCapture = async (value: unknown): Promise<boolean> => {
    if (deps.isQuitting()) throw new Error(t('desktop.quitting'));
    const dataUrl = await captureDataUrl(captureRef(value));
    if (!dataUrl) return false;
    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) return false;
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
    return true;
  };
  deps.handle('lair:copy-capture', (_event, value: unknown): Promise<boolean> => copyCapture(value));
  let captureSaving = false;
  deps.handle('lair:save-capture', async (event, value: unknown, suggestedName: unknown): Promise<{ path: string; size: number; sha256: string } | null> => {
    if (deps.isQuitting()) throw new Error(t('desktop.quitting'));
    // Pin the save dialog to the sending window at request entry even if focus changes.
    const owner = deps.windowOf(event);
    const ref = captureRef(value);
    if (captureSaving || deps.fileOutputBusy()) throw new Error(systemText('desktopSystem.output.busyCopy'));
    captureSaving = true;
    try {
      const bytes = await captureBytes(ref);
      // Skip the save dialog if the sender has since closed.
      if (owner?.isDestroyed()) return null;
      const name = (typeof suggestedName === 'string' ? basename(suggestedName) : '').replace(/[\\/\u0000-\u001f\u007f:]/g, '_').slice(0, 200);
      const destination = await pickNewFile(owner, {
        title: systemText('desktopSystem.output.copyTitle'), buttonLabel: systemText('desktopSystem.output.copyButton'),
        defaultPath: join(app.getPath('downloads'), !name || name === '.' || name === '..' ? 'lair-capture.jpg' : name),
        message: systemText('desktopSystem.output.replaceNote'),
      }, () => { if (deps.isQuitting()) throw new Error(t('desktop.quitting')); });
      if (!destination) return null;
      await saveBytes(destination.path, bytes, destination.target);
      return { path: destination.path, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
    } finally { captureSaving = false; }
  });
  return {
    copy: copyCapture,
    saveTo: async (value, destination) => {
      if (deps.isQuitting()) throw new Error(t('desktop.quitting'));
      const ref = captureRef(value);
      if (captureSaving || deps.fileOutputBusy()) throw new WireError(wire('wireRemote.save.busy'));
      captureSaving = true;
      try {
        const picked = await aiDestination(destination);
        const bytes = await captureBytes(ref);
        await saveBytes(picked.path, bytes, picked.target);
        return { path: picked.path, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
      } finally { captureSaving = false; }
    },
  };
}
