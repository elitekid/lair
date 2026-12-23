// Read user-selected password files (CSV or ZIP) without logging values.
import { constants } from 'node:fs';
import { matchesFile } from './file-identity';
import { open, realpath } from 'node:fs/promises';
import { ImportFailure } from './protocol';
import type { ImportLogin, ReadPasswordFile } from './protocol';
import { mapPasswordRows, parseCsv } from './csv';
import { csvEntries } from './zip';

const MAX_FILE = 100 * 1024 * 1024;
const BATCH = 200;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Find a password table in strict UTF-8 CSV or return null. */
function tableOf(bytes: Uint8Array): { items: ImportLogin[] } | null {
  try { return mapPasswordRows(parseCsv(utf8.decode(bytes))); } catch { return null; }
}

export const readPasswordFile: ReadPasswordFile = async (path, ctx, expected) => {
  let file: Buffer;
  try {
    const resolved = await realpath(path);
    if (expected && resolved !== expected.realPath) throw new ImportFailure('bad-file');
    const handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_FILE || (expected && !matchesFile(expected, info))) throw new ImportFailure('bad-file');
      file = await handle.readFile();
      if (expected && !matchesFile(expected, await handle.stat())) throw new ImportFailure('bad-file');
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new ImportFailure((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not-found' : 'bad-file');
  }

  let found: { items: ImportLogin[] } | null = null;
  if (file.length >= 4 && file.readUInt32BE(0) === 0x504b0304) {
    for (const entry of csvEntries(file)) {
      found = tableOf(entry);
      if (found) break;
    }
  } else {
    found = tableOf(file);
  }
  if (!found) throw new ImportFailure('bad-file');

  let batch: ImportLogin[] = [];
  let empty = 0;
  for (const item of found.items) {
    if (item.password === '') { empty++; continue; }
    batch.push(item);
    if (batch.length >= BATCH) { ctx.sink.logins(batch); batch = []; }
  }
  if (batch.length) ctx.sink.logins(batch);
  if (empty) ctx.sink.skip('passwords', 'no-password', empty);
};
