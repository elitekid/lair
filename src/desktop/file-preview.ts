import { app, clipboard, ClipboardItem, nativeImage } from 'electron';
import type { FilePreview } from '../shared/contracts';
import { t } from '../shared/i18n/desktop';
import type { CallBackendOptions } from './backend-link';
import type { IpcRegister } from './ipc-register';
import { createSvgRaster, rasterSide, type SvgRaster } from './svg-raster';

/** Limits on longest edge, total pixels and PNG size for enlarged SVG previews. */
const VIEW_SIDE = 2048;
const VIEW_RETRY_SIDE = 1024;
const VIEW_PIXELS = 4_194_304;
const VIEW_BYTES = 4 * 1024 * 1024;

interface FilePreviewDependencies {
  handle: IpcRegister['handle'];
  callBackend(request: unknown, options?: CallBackendOptions): Promise<unknown>;
  isQuitting(): boolean;
  /** Conversation window OS process ID. Skip rendering if the drawing window shares that process. */
  mainPid(): number | undefined;
}

/** Preserve aspect ratio within longest edge side and total pixel limit VIEW_PIXELS. */
function viewBox(width: number, height: number, side: number): { width: number; height: number } {
  let scale = side / Math.max(width, height);
  if (width * height * scale * scale > VIEW_PIXELS) scale = Math.sqrt(VIEW_PIXELS / (width * height));
  return { width: rasterSide(width * scale), height: rasterSide(height * scale) };
}

/**
 * If the backend preview contains SVG bytes, render a viewer-sized PNG into dataUrl and remove svg. Otherwise leave it unchanged.
 * Reject rendering failures so the viewer shows imageViewer.loadFailed.
 */
export async function fillSvg(raster: SvgRaster, preview: FilePreview): Promise<FilePreview> {
  if (!preview?.svg) return preview;
  const { svg, ...rest } = preview;
  if (!(svg.width > 0) || !(svg.height > 0)) throw new Error(t('desktop.backend.errorGeneric'));
  const bytes = Buffer.from(svg.bytes, 'base64');
  // For PNGs over 4 MiB retry once with a 1024 px long edge. Fail if still too large.
  for (const side of [VIEW_SIDE, VIEW_RETRY_SIDE]) {
    const image = await raster.rasterize(bytes, viewBox(svg.width, svg.height, side));
    if (!image) break;
    const png = image.toPNG();
    if (png.length <= VIEW_BYTES) return { ...rest, dataUrl: `data:image/png;base64,${png.toString('base64')}` };
  }
  throw new Error(t('desktop.backend.errorGeneric'));
}

/** Validate originals via preview-file for both previews and image copying. Convert embedded SVGs to PNG. */
export async function loadImagePreview(callBackend: FilePreviewDependencies['callBackend'], raster: SvgRaster, target: unknown, backendOptions?: CallBackendOptions): Promise<FilePreview> {
  return fillSvg(raster, await callBackend({ kind: 'preview-file', target }, backendOptions) as FilePreview);
}

export function registerFilePreview(deps: FilePreviewDependencies): { raster: SvgRaster; fillSvg(preview: FilePreview): Promise<FilePreview> } {
  const raster = createSvgRaster({ mainPid: deps.mainPid, isQuitting: deps.isQuitting });
  // Clean up rendering timers, observers and windows on app exit.
  app.once('will-quit', () => raster.dispose());
  deps.handle('lair:preview-file', async (_event, target: unknown) => {
    if (deps.isQuitting()) throw new Error(t('desktop.quitting'));
    return loadImagePreview(deps.callBackend, raster, target);
  });
  // For image copying the main process writes bytes verified through the same preview-file request to the system clipboard.
  // Keep clipboard write access out of the renderer. Return false for unreadable files or non-images.
  deps.handle('lair:copy-image', async (_event, target: unknown): Promise<boolean> => {
    if (deps.isQuitting()) throw new Error(t('desktop.quitting'));
    const preview = await loadImagePreview(deps.callBackend, raster, target) as { kind?: unknown; dataUrl?: unknown } | null;
    if (preview?.kind !== 'image' || typeof preview.dataUrl !== 'string' || !preview.dataUrl.startsWith('data:image/')) return false;
    const image = nativeImage.createFromDataURL(preview.dataUrl);
    if (image.isEmpty()) return false;
    // Electron 44 writes PNG via ClipboardItem only, matching the read API in file-input.ts.
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
    return true;
  });
  return { raster, fillSvg: preview => fillSvg(raster, preview) };
}
