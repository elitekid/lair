// Read Chromium Login Data and Cookies from copied databases row by row and emit decoded batches without logging values.
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserImportError, BrowserImportSkip } from '../../../shared/browser-import';
import { openChromiumKeyring, type LazyChromiumKeyring } from './chromium-keys';
import { closeDbCopy, cookieRows, loginRows, openDbCopy } from './db-copy';
import { ImportFailure } from './protocol';
import type {
  DetectedBrowser, DetectedProfile, ImportCookie, ImportLogin, ImportPart, ReadChromiumCookies, ReadChromiumLogins, ReadContext,
} from './protocol';

const LOGIN_BATCH = 200;
const COOKIE_BATCH = 1000;

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

function isUtf8(decoder: TextDecoder, data: Uint8Array): boolean {
  try { decoder.decode(data); return true; } catch { return false; }
}

class Skips {
  private counts = new Map<BrowserImportSkip, number>();
  add(reason: BrowserImportSkip): void { this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1); }
  flush(part: ImportPart, ctx: ReadContext): void {
    for (const [reason, count] of this.counts) ctx.sink.skip(part, reason, count);
    this.counts.clear();
  }
}

async function readLoginFile(path: string, ctx: ReadContext, keyring: LazyChromiumKeyring, skips: Skips): Promise<void> {
  const db = await openDbCopy(path, ctx.tempDir);
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let batch: ImportLogin[] = [];
    for (const [skip, url, username, sealed] of loginRows(db)) {
      if (skip) { skips.add(skip as BrowserImportSkip); continue; }
      const encrypted = Buffer.from(sealed, 'hex');
      await keyring.prepare(encrypted, (plain) => isUtf8(decoder, plain));
      const out = keyring.decrypt(encrypted);
      if (!out.ok) { skips.add(out.reason); continue; }
      let password: string;
      try { password = decoder.decode(out.bytes); } catch { skips.add('undecryptable'); continue; }
      batch.push({ url, username, password });
      if (batch.length >= LOGIN_BATCH) { ctx.sink.logins(batch); batch = []; }
    }
    if (batch.length > 0) ctx.sink.logins(batch);
  } finally {
    closeDbCopy(db);
  }
}

async function readLogins(profile: DetectedProfile, ctx: ReadContext, keyring: LazyChromiumKeyring): Promise<void> {
  ctx.sink.phase('reading-passwords');
  const skips = new Skips();
  let found = false;
  try {
    for (const name of ['Login Data', 'Login Data For Account']) {
      const path = join(profile.path, name);
      if (!(await isFile(path))) continue;
      found = true;
      await readLoginFile(path, ctx, keyring, skips);
    }
  } finally {
    skips.flush('passwords', ctx);
  }
  if (!found) throw new ImportFailure('not-found');
}

async function readCookieFile(path: string, ctx: ReadContext, keyring: LazyChromiumKeyring, skips: Skips): Promise<void> {
  const db = await openDbCopy(path, ctx.tempDir);
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let batch: ImportCookie[] = [];
    for (const { skip, cookie, sealed: encrypted, sealedHost } of cookieRows(db, 'chromium')) {
      if (skip) { skips.add(skip as BrowserImportSkip); continue; }
      if (encrypted.length > 0) {
        const hostHash = sealedHost ? createHash('sha256').update(sealedHost, 'utf8').digest() : null;
        await keyring.prepare(encrypted, (candidate) => {
          if (!hostHash) return isUtf8(decoder, candidate);
          return candidate.length >= 32 && candidate.subarray(0, 32).equals(hostHash) && isUtf8(decoder, candidate.subarray(32));
        });
        const out = keyring.decrypt(encrypted);
        if (!out.ok) { skips.add(out.reason); continue; }
        let plain = out.bytes;
        if (hostHash) {
          if (plain.length < 32 || !plain.subarray(0, 32).equals(hostHash)) {
            skips.add('undecryptable');
            continue;
          }
          plain = plain.subarray(32);
        }
        try { cookie.value = decoder.decode(plain); } catch { skips.add('undecryptable'); continue; }
      }
      batch.push(cookie);
      if (batch.length >= COOKIE_BATCH) {
        const full = batch;
        batch = [];
        await ctx.sink.cookies(full);
      }
    }
    if (batch.length > 0) await ctx.sink.cookies(batch);
  } finally {
    closeDbCopy(db);
  }
}

async function readCookies(profile: DetectedProfile, ctx: ReadContext, keyring: LazyChromiumKeyring): Promise<void> {
  ctx.sink.phase('reading-cookies');
  const network = join(profile.path, 'Network', 'Cookies');
  const path = (await isFile(network)) ? network : join(profile.path, 'Cookies');
  if (!(await isFile(path))) throw new ImportFailure('not-found');
  const skips = new Skips();
  try {
    await readCookieFile(path, ctx, keyring, skips);
  } finally {
    skips.flush('cookies', ctx);
  }
}

export const readChromiumLogins: ReadChromiumLogins = async (browser, profile, ctx) => {
  await readLogins(profile, ctx, await openChromiumKeyring(browser, ctx));
};

export const readChromiumCookies: ReadChromiumCookies = async (browser, profile, ctx) => {
  await readCookies(profile, ctx, await openChromiumKeyring(browser, ctx));
};

function codeOf(err: unknown): BrowserImportError {
  return err instanceof ImportFailure ? err.code : 'failed';
}

/** Open the keyring once and read passwords and cookies independently. Report a failed part and continue with the other. */
export async function readChromium(
  browser: DetectedBrowser, profile: DetectedProfile, ctx: ReadContext,
  what: { passwords: boolean; cookies: boolean },
  part: (p: ImportPart, error?: BrowserImportError) => void,
): Promise<void> {
  const keyring = await openChromiumKeyring(browser, ctx);
  if (what.passwords) {
    try { await readLogins(profile, ctx, keyring); part('passwords'); } catch (err) { part('passwords', codeOf(err)); }
  }
  if (what.cookies) {
    try { await readCookies(profile, ctx, keyring); part('cookies'); } catch (err) { part('cookies', codeOf(err)); }
  }
}
