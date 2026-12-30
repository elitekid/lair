import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { t } from '../shared/i18n/desktop-system';
import { decodeWave } from './speech-rules';

const MAX_WAVE_BYTES = 16 * 1024 * 1024;
const invalid = () => new Error(t('desktopSystem.speech.badWave'));

/** Bound the read even if the file grows after stat. Never open a pipe or follow a final symlink. */
export async function readSpeechWave(file: unknown): Promise<ArrayBuffer> {
  if (typeof file !== 'string' || !isAbsolute(file) || !(await lstat(file)).isFile()) throw invalid();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 44 || info.size > MAX_WAVE_BYTES) throw invalid();
    const buffer = Buffer.allocUnsafe(info.size);
    for (let offset = 0; offset < info.size;) {
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    const pcm = decodeWave(buffer);
    if (!pcm.byteLength) throw invalid();
    return pcm;
  } finally { await handle.close(); }
}
