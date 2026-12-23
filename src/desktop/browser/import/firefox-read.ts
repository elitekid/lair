// Read Firefox logins.json and cookies.sqlite without including values in logs or errors.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImportFailure } from './protocol';
import type { ImportCookie, ImportLogin, ReadFirefoxCookies, ReadFirefoxLogins } from './protocol';
import { closeDbCopy, cookieRows, openDbCopy } from './db-copy';

const LOGIN_BATCH = 200;
const COOKIE_BATCH = 1000;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Decode decrypted bytes as strict UTF-8 or return null. */
function text(bytes: Buffer | null): string | null {
  if (!bytes) return null;
  try { return utf8.decode(bytes); } catch { return null; }
}

export const readFirefoxLogins: ReadFirefoxLogins = async (profile, keys, ctx) => {
  let raw: string;
  try {
    raw = await readFile(join(profile.path, 'logins.json'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new ImportFailure('failed');
  }
  let list: unknown;
  try { list = (JSON.parse(raw) as { logins?: unknown }).logins; } catch { throw new ImportFailure('bad-file'); }
  if (!Array.isArray(list)) return;

  let batch: ImportLogin[] = [];
  let undecryptable = 0;
  let noPassword = 0;
  for (const entry of list as Record<string, unknown>[]) {
    const hostname = entry?.hostname;
    if (typeof hostname !== 'string' || hostname.startsWith('chrome://')) continue;
    const encPassword = entry.encryptedPassword;
    if (typeof encPassword !== 'string' || encPassword === '') { noPassword++; continue; }
    const password = text(keys.decrypt(encPassword));
    if (password === null) { undecryptable++; continue; }
    if (password === '') { noPassword++; continue; }
    const encUser = entry.encryptedUsername;
    let username = '';
    if (typeof encUser === 'string' && encUser !== '') {
      const u = text(keys.decrypt(encUser));
      if (u === null) { undecryptable++; continue; }
      username = u;
    }
    batch.push({ url: hostname, username, password });
    if (batch.length >= LOGIN_BATCH) { ctx.sink.logins(batch); batch = []; }
  }
  if (batch.length) ctx.sink.logins(batch);
  if (undecryptable) ctx.sink.skip('passwords', 'undecryptable', undecryptable);
  if (noPassword) ctx.sink.skip('passwords', 'no-password', noPassword);
};

export const readFirefoxCookies: ReadFirefoxCookies = async (profile, ctx) => {
  const db = await openDbCopy(join(profile.path, 'cookies.sqlite'), ctx.tempDir);
  try {
    let batch: ImportCookie[] = [];
    let container = 0;
    let partitioned = 0;
    for (const { skip, cookie } of cookieRows(db, 'firefox')) {
      if (skip === 'container') { container++; continue; }
      if (skip) { partitioned++; continue; }
      batch.push(cookie);
      if (batch.length >= COOKIE_BATCH) { await ctx.sink.cookies(batch); batch = []; }
    }
    if (batch.length) await ctx.sink.cookies(batch);
    if (container) ctx.sink.skip('cookies', 'container', container);
    if (partitioned) ctx.sink.skip('cookies', 'partitioned', partitioned);
  } finally {
    closeDbCopy(db);
  }
};
