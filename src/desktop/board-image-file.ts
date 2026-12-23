import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { BOARD_IMAGE_MAX_BYTES } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';

// AI app.board-add-image takes an absolute path in place of the picker.
// Match interactive board-add-image PNG and BOARD_IMAGE_MAX_BYTES limits. The backend (boards.ts) rechecks dimensions, pixel count and PNG header.
// Use asynchronous I/O only, avoid following links (O_NOFOLLOW) and reject nonregular files.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 8 signature bytes + 8 IHDR length and name bytes + 8 dimension bytes. */
const PNG_HEAD_BYTES = 24;

export async function readBoardImageFile(value: unknown): Promise<{ original: Uint8Array; pxW: number; pxH: number }> {
  if (typeof value !== 'string' || !value || value.length > 32768 || value.includes('\0') || !isAbsolute(value)) throw new WireError(wire('wireRemote.app.imagePathInvalid'));
  const invalid = (): WireError => new WireError(wire('wireRemote.app.imageFileInvalid'));
  const handle = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => { throw invalid(); });
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < PNG_HEAD_BYTES || info.size > BOARD_IMAGE_MAX_BYTES) throw invalid();
    const data = await handle.readFile();
    if (data.byteLength < PNG_HEAD_BYTES || data.byteLength > BOARD_IMAGE_MAX_BYTES || !data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw invalid();
    return { original: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), pxW: data.readUInt32BE(16), pxH: data.readUInt32BE(20) };
  } finally { await handle.close().catch(() => undefined); }
}
