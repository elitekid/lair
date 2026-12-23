// Chromium value keys from macOS Keychain, Linux secret storage or Windows DPAPI. Retrieve once per job and never persist values.
import { execFile, spawn } from 'node:child_process';
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { win32 } from 'node:path';
import { ImportFailure } from './protocol';
import type { ChromiumKeyring, DetectedBrowser, ReadContext } from './protocol';

/** Complete asynchronous key retrieval in prepare before the protocol's synchronous decrypt. */
export interface LazyChromiumKeyring extends ChromiumKeyring {
  /** Prepare the key for this value. Invoke the tool once and cache the result, including failure. */
  prepare(value: Uint8Array, accept?: (plain: Buffer) => boolean): Promise<void>;
}

type Decrypted = ReturnType<ChromiumKeyring['decrypt']>;

const TIMEOUT_MS = 120_000;
const IV = Buffer.alloc(16, 0x20);
const V2_SCHEMA = 'chrome_libsecret_os_crypt_password_v2';
const OLD_SCHEMA = 'chrome_libsecret_os_crypt_password';
const DPAPI_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Security',
  '$i=[Console]::In.ReadToEnd().Trim()',
  '$b=[Convert]::FromBase64String($i)',
  "$o=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')",
  '[Console]::Out.Write([Convert]::ToBase64String($o))',
].join(';');

const UNDECRYPTABLE: Decrypted = { ok: false, reason: 'undecryptable' };

function asBuffer(value: Uint8Array): Buffer {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function prefixOf(value: Uint8Array): string {
  return asBuffer(value).subarray(0, 3).toString('latin1');
}

function deriveKey(password: Buffer, iterations: number): Buffer {
  return pbkdf2Sync(password, 'saltysalt', iterations, 16, 'sha1');
}

/** Require valid PKCS7 padding before returning a value. */
function cbc(key: Buffer, body: Buffer): Buffer | null {
  if (body.length === 0 || body.length % 16 !== 0) return null;
  try {
    const d = createDecipheriv('aes-128-cbc', key, IV);
    return Buffer.concat([d.update(body), d.final()]);
  } catch { return null; }
}

/** 12-byte nonce + ciphertext + 16-byte tag. */
function gcm(key: Buffer, body: Buffer): Buffer | null {
  if (body.length < 28) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', key, body.subarray(0, 12));
    d.setAuthTag(body.subarray(body.length - 16));
    return Buffer.concat([d.update(body.subarray(12, body.length - 16)), d.final()]);
  } catch { return null; }
}

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === 'object' ? (err as NodeJS.ErrnoException).code : undefined;
}

function run(file: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'buffer', timeout: TIMEOUT_MS, maxBuffer: 1 << 20, windowsHide: true, shell: false }, (err, stdout) => {
      if (err) reject(err); else resolve(stdout);
    });
  });
}

function stripNewline(buf: Buffer): Buffer {
  return buf.length > 0 && buf[buf.length - 1] === 0x0a ? buf.subarray(0, buf.length - 1) : buf;
}

async function macKey(browser: DetectedBrowser): Promise<Buffer> {
  if (!browser.keychainService) throw new ImportFailure('keystore-denied');
  const args = ['find-generic-password', '-w', '-s', browser.keychainService];
  if (browser.keychainAccount) args.push('-a', browser.keychainAccount);
  let out: Buffer;
  try { out = await run('/usr/bin/security', args); } catch { throw new ImportFailure('keystore-denied'); }
  const password = stripNewline(out);
  if (password.length === 0) throw new ImportFailure('keystore-denied');
  return deriveKey(password, 1003);
}

/** Collect v11 candidates once per store per job. A missing tool returns missing without throwing. */
async function linuxV11Passwords(browser: DetectedBrowser, tool: 'secret' | 'kwallet'): Promise<{ found: Buffer[]; missing: boolean }> {
  let missing = tool === 'kwallet' && !browser.kwallet;
  const found: Buffer[] = [];
  const add = (password: Buffer | null): void => {
    if (!password || password.length === 0) return;
    found.push(password);
    const trimmed = stripNewline(password);
    if (trimmed.length !== password.length && trimmed.length > 0) found.push(trimmed);
  };
  const lookup = async (file: string, args: string[]): Promise<Buffer | null> => {
    try { return await run(file, args); } catch (err) {
      if (errnoCode(err) === 'ENOENT') missing = true;
      return null;
    }
  };
  if (tool === 'secret') {
    const applications = browser.secretApplications ?? ['chromium', 'chrome'];
    for (const schema of [V2_SCHEMA, OLD_SCHEMA]) {
      for (const application of applications) {
        if (missing) break;
        add(await lookup('secret-tool', ['lookup', 'xdg:schema', schema, 'application', application]));
      }
    }
  } else if (browser.kwallet && !missing) {
    const out = await lookup('kwallet-query', ['-r', browser.kwallet.entry, '-f', browser.kwallet.folder, 'kdewallet']);
    add(out && stripNewline(out));
  }
  return { found, missing };
}

/** Return a matching candidate key or null for this row only. Retry on the next row. */
function matchV11Key(passwords: Buffer[], sample: Buffer, accept?: (plain: Buffer) => boolean): Buffer | null {
  const body = sample.subarray(3);
  for (const password of passwords) {
    const key = deriveKey(password, 1);
    const plain = cbc(key, body);
    if (plain && (!accept || accept(plain))) return key;
  }
  return null;
}

/** Pass DPAPI-wrapped values only through stdin. */
function dpapi(data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fail = (): void => reject(new ImportFailure('keystore-denied'));
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_SCRIPT], { shell: false, windowsHide: true });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', () => { /* Drain stderr. */ });
    child.stdin.on('error', () => { /* Child already exited. */ });
    child.on('error', () => { clearTimeout(timer); fail(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) { fail(); return; }
      resolve(Buffer.from(Buffer.concat(chunks).toString('ascii').trim(), 'base64'));
    });
    child.stdin.end(data.toString('base64'));
  });
}

async function winKey(browser: DetectedBrowser): Promise<Buffer> {
  let wrapped: Buffer;
  try {
    const text = (await readFile(win32.join(browser.root, 'Local State'), 'utf8')).replace(/^﻿/, '');
    const key = JSON.parse(text)?.os_crypt?.encrypted_key;
    if (typeof key !== 'string') throw new Error('no key');
    wrapped = Buffer.from(key, 'base64');
  } catch { throw new ImportFailure('keystore-denied'); }
  if (wrapped.subarray(0, 5).toString('latin1') !== 'DPAPI') throw new ImportFailure('keystore-denied');
  const key = await dpapi(wrapped.subarray(5));
  if (key.length !== 32) throw new ImportFailure('keystore-denied');
  return key;
}

export async function openChromiumKeyring(browser: DetectedBrowser, ctx: ReadContext): Promise<LazyChromiumKeyring> {
  const platform = ctx.platform;
  let macP: Promise<Buffer> | undefined;
  let winP: Promise<Buffer> | undefined;
  let secretP: Promise<{ found: Buffer[]; missing: boolean }> | undefined;
  let kwalletP: Promise<{ found: Buffer[]; missing: boolean }> | undefined;
  let mac: Buffer | undefined;
  let win: Buffer | undefined;
  let v11: Buffer | null | undefined;
  let peanuts: Buffer | undefined;

  return {
    async prepare(value, accept) {
      const prefix = prefixOf(value);
      if (platform === 'darwin' && prefix === 'v10') {
        macP ??= macKey(browser);
        mac = await macP;
      } else if (platform === 'win32' && prefix === 'v10') {
        winP ??= winKey(browser);
        win = await winP;
      } else if (platform === 'linux' && prefix === 'v11') {
        if (v11) return;
        secretP ??= linuxV11Passwords(browser, 'secret');
        const secret = await secretP;
        v11 = matchV11Key(secret.found, asBuffer(value), accept);
        if (v11) return;
        // Defer KDE Wallet to avoid a prompt when secret-tool succeeds.
        kwalletP ??= linuxV11Passwords(browser, 'kwallet');
        const kwallet = await kwalletP;
        if (secret.found.length === 0 && kwallet.found.length === 0) {
          throw new ImportFailure(secret.missing && kwallet.missing ? 'keystore-tool-missing' : 'keystore-denied');
        }
        v11 = matchV11Key(kwallet.found, asBuffer(value), accept);
      }
    },
    decrypt(value): Decrypted {
      const prefix = prefixOf(value);
      const body = asBuffer(value).subarray(3);
      let out: Buffer | null = null;
      if (platform === 'win32') {
        if (prefix === 'v20') return { ok: false, reason: 'abe' };
        if (prefix !== 'v10') return { ok: false, reason: 'unknown-format' };
        out = win ? gcm(win, body) : null;
      } else if (platform === 'darwin') {
        if (prefix !== 'v10') return { ok: false, reason: 'unknown-format' };
        out = mac ? cbc(mac, body) : null;
      } else if (platform === 'linux') {
        if (prefix === 'v10') {
          peanuts ??= deriveKey(Buffer.from('peanuts'), 1);
          out = cbc(peanuts, body);
        } else if (prefix === 'v11') {
          out = v11 ? cbc(v11, body) : null;
        } else return { ok: false, reason: 'unknown-format' };
      } else return { ok: false, reason: 'unknown-format' };
      return out ? { ok: true, bytes: out } : UNDECRYPTABLE;
    },
  };
}
