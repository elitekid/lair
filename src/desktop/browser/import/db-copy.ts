// Open only temporary database copies. The main process cleans up the temporary directory.
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { storeNative, type SessionDb } from '../../../backend/store-native';
import { ImportFailure } from './protocol';
import type { ImportCookie, OpenDbCopy } from './protocol';

/** Batch of fields from the copy. value is the next row number or -1 at the end. */
interface Cells { code: number; value: number; message: string; cells: string[] }

/** native/checkpoints/store_side.pruv handles SQL and field decoding. */
interface CopyNative {
  sdCopyOpen(path: string): SessionDb;
  sdCopyLogins(db: SessionDb, after: number): Cells;
  sdCopyCookies(db: SessionDb, after: number, now: number): Cells;
  sdCopyFirefoxCookies(db: SessionDb, after: number, now: number): Cells;
  sdCopyNssKeys(db: SessionDb): Cells;
}

const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);

function errno(err: unknown): string | undefined {
  return err && typeof err === 'object' ? (err as NodeJS.ErrnoException).code : undefined;
}

function copyFailure(err: unknown): ImportFailure {
  const code = errno(err);
  if (code === 'ENOENT') return new ImportFailure('not-found');
  if (code && BUSY.has(code)) return new ImportFailure('browser-running');
  return new ImportFailure('failed');
}

/** Copy the main file and any -wal and -journal companions with matching names. */
async function copySet(source: string, dir: string): Promise<string> {
  const dest = join(dir, 'db');
  try { await copyFile(source, dest); } catch (err) { throw copyFailure(err); }
  for (const suffix of ['-wal', '-journal']) {
    try { await copyFile(source + suffix, dest + suffix); } catch (err) {
      if (errno(err) === 'ENOENT') continue;
      throw copyFailure(err);
    }
  }
  return dest;
}

/** Open writable for WAL replay. Return null unless validation reports ok. */
function openChecked(path: string): SessionDb | null {
  const native = storeNative<CopyNative>();
  const db = native.sdCopyOpen(path);
  return native.storeOpenResult(db).code === 0 ? db : null;
}

export function closeDbCopy(db: SessionDb): void {
  storeNative<CopyNative>().storeClose(db);
}

function cellsOf(page: Cells): string[] {
  if (page.code === 0) return page.cells;
  throw new ImportFailure(page.code === 4 ? 'unsupported' : 'failed');
}

/** Emit rows of width fields from each batch. */
function* pages(read: (after: number) => Cells, width: number): Generator<string[]> {
  for (let after = -1; ;) {
    const page = read(after);
    const cells = cellsOf(page);
    for (let i = 0; i < cells.length; i += width) yield cells.slice(i, i + width);
    if (page.value < 0) return;
    after = page.value;
  }
}

/** [skip reason, URL, name, encrypted password hex] */
export function loginRows(db: SessionDb): Generator<string[]> {
  const native = storeNative<CopyNative>();
  return pages((after) => native.sdCopyLogins(db, after), 4);
}

export interface CookieRow { skip: string; cookie: ImportCookie; sealed: Buffer; sealedHost: string }

/** For nonempty sealed, the caller decodes cookie.value. sealedHost is the source for the host verification prefix. */
export function* cookieRows(db: SessionDb, kind: 'chromium' | 'firefox'): Generator<CookieRow> {
  const native = storeNative<CopyNative>();
  const now = Date.now() / 1000;
  const read = kind === 'firefox'
    ? (after: number): Cells => native.sdCopyFirefoxCookies(db, after, now)
    : (after: number): Cells => native.sdCopyCookies(db, after, now);
  for (const [skip, name, value, sealed, sealedHost, path, url, domain, secure, httpOnly, sameSite, expires] of pages(read, 12)) {
    const cookie: ImportCookie = {
      url, name, value: Buffer.from(value, 'hex').toString('utf8'), path,
      secure: secure === '1', httpOnly: httpOnly === '1', sameSite: sameSite as ImportCookie['sameSite'],
    };
    if (domain) cookie.domain = domain;
    if (expires) cookie.expirationDate = Number(expires);
    yield { skip, cookie, sealed: Buffer.from(sealed, 'hex'), sealedHost };
  }
}

/** key4.db pairs begin with verification (item1 and item2), followed by keys (a11 and a102). */
export function nssKeyRows(db: SessionDb): Buffer[] {
  return cellsOf(storeNative<CopyNative>().sdCopyNssKeys(db)).map((hex) => Buffer.from(hex, 'hex'));
}

export const openDbCopy: OpenDbCopy = async (source, tempDir) => {
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    const dir = await mkdtemp(join(tempDir, 'db-'));
    try {
      const db = openChecked(await copySet(source, dir));
      if (db) return db;
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    await rm(dir, { recursive: true, force: true });
  }
  throw new ImportFailure('browser-running');
};
