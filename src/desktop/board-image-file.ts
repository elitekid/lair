import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { BOARD_IMAGE_MAX_BYTES } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { requireAssets } from './assets-native';

// AI app.board-add-image takes an absolute path in place of the picker.
// Match interactive board-add-image PNG and BOARD_IMAGE_MAX_BYTES limits. The backend (boards.ts) rechecks dimensions, pixel count and PNG header.
// Use asynchronous I/O only, avoid following links (O_NOFOLLOW) and reject nonregular files.
// native/assets/preview.pruv checks the path, size and header. The open stays here: Windows follows a final link through this call,
// and the Pruv open refuses one.

export async function readBoardImageFile(value: unknown): Promise<{ original: Uint8Array; pxW: number; pxH: number }> {
  const assets = requireAssets();
  if (typeof value !== 'string' || !assets.previewImagePath(value, process.platform === 'win32')) {
    throw new WireError(wire('wireRemote.app.imagePathInvalid'));
  }
  const invalid = (): WireError => new WireError(wire('wireRemote.app.imageFileInvalid'));
  const handle = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => { throw invalid(); });
  try {
    const info = await handle.stat();
    if (!assets.previewImageSize(info.isFile(), info.size, BOARD_IMAGE_MAX_BYTES)) throw invalid();
    const data = await handle.readFile();
    const image = assets.previewImagePng(data, BOARD_IMAGE_MAX_BYTES);
    if (!image.ok) throw invalid();
    return { original: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), pxW: image.width, pxH: image.height };
  } finally { await handle.close().catch(() => undefined); }
}
