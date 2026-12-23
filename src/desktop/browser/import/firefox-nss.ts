// Parse Firefox key4.db keys without including values in errors.
import { createDecipheriv, createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { join } from 'node:path';
import { ImportFailure } from './protocol';
import type { DetectedProfile, FirefoxKeys, OpenFirefoxKeys, ReadContext } from './protocol';
import { closeDbCopy, nssKeyRows, openDbCopy } from './db-copy';

const OID_PBES2 = '1.2.840.113549.1.5.13';
const OID_PBKDF2 = '1.2.840.113549.1.5.12';
const OID_PBE_3DES = '1.2.840.113549.1.12.5.1.3';
const OID_AES256_CBC = '2.16.840.1.101.3.4.1.42';
const OID_3DES_CBC = '1.2.840.113549.3.7';
const PRF_NAMES: Record<string, string> = {
  '1.2.840.113549.2.9': 'sha256', '1.2.840.113549.2.10': 'sha384', '1.2.840.113549.2.11': 'sha512',
};
const MAX_ITERATIONS = 10_000_000;

interface Tlv { tag: number; body: Buffer; next: number }

/** Read one DER item. Out-of-bounds data is unsupported. */
function readTlv(buf: Buffer, off: number): Tlv {
  if (off + 2 > buf.length) throw new ImportFailure('unsupported');
  const tag = buf[off];
  let len = buf[off + 1];
  let pos = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || pos + n > buf.length) throw new ImportFailure('unsupported');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos + i];
    pos += n;
  }
  if (pos + len > buf.length) throw new ImportFailure('unsupported');
  return { tag, body: buf.subarray(pos, pos + len), next: pos + len };
}

/** Read all child items. */
function children(body: Buffer): Tlv[] {
  const out: Tlv[] = [];
  for (let off = 0; off < body.length;) {
    const t = readTlv(body, off);
    out.push(t);
    off = t.next;
  }
  return out;
}

function expectTag(t: Tlv | undefined, tag: number): Buffer {
  if (!t || t.tag !== tag) throw new ImportFailure('unsupported');
  return t.body;
}

function oidString(body: Buffer): string {
  if (body.length === 0) throw new ImportFailure('unsupported');
  const parts: number[] = [Math.floor(body[0] / 40), body[0] % 40];
  let v = 0;
  for (let i = 1; i < body.length; i++) {
    v = v * 128 + (body[i] & 0x7f);
    if (!(body[i] & 0x80)) { parts.push(v); v = 0; }
  }
  return parts.join('.');
}

function intValue(body: Buffer): number {
  let v = 0;
  for (const b of body) v = v * 256 + b;
  return v;
}

/** Remove PKCS7 padding or return null if invalid. */
function unpad(buf: Buffer, block: number): Buffer | null {
  if (buf.length === 0 || buf.length % block !== 0) return null;
  const n = buf[buf.length - 1];
  if (n < 1 || n > block || n > buf.length) return null;
  for (let i = buf.length - n; i < buf.length; i++) if (buf[i] !== n) return null;
  return buf.subarray(0, buf.length - n);
}

function cbcDecrypt(algo: 'aes-256-cbc' | 'des-ede3-cbc', key: Buffer, iv: Buffer, data: Buffer): Buffer | null {
  try {
    const d = createDecipheriv(algo, key, iv);
    d.setAutoPadding(false);
    const plain = Buffer.concat([d.update(data), d.final()]);
    return unpad(plain, algo === 'aes-256-cbc' ? 16 : 8);
  } catch {
    return null;
  }
}

const sha1 = (...parts: Buffer[]): Buffer => { const h = createHash('sha1'); for (const p of parts) h.update(p); return h.digest(); };
const hmac1 = (key: Buffer, ...parts: Buffer[]): Buffer => { const h = createHmac('sha1', key); for (const p of parts) h.update(p); return h.digest(); };

/** Decode a DER encrypted item (PBES2 or legacy SHA1-3DES) with k. Unknown OIDs are unsupported. Return null on decryption failure. */
function decryptEntry(der: Buffer, k: Buffer): Buffer | null {
  const top = readTlv(der, 0);
  const [algId, cipherText] = children(expectTag(top, 0x30));
  const ct = expectTag(cipherText, 0x04);
  const [oidT, params] = children(expectTag(algId, 0x30));
  const oid = oidString(expectTag(oidT, 0x06));
  if (oid === OID_PBES2) {
    const [kdf, enc] = children(expectTag(params, 0x30));
    const [kdfOid, kdfParams] = children(expectTag(kdf, 0x30));
    if (oidString(expectTag(kdfOid, 0x06)) !== OID_PBKDF2) throw new ImportFailure('unsupported');
    const [saltT, ...rest] = children(expectTag(kdfParams, 0x30));
    const salt = expectTag(saltT, 0x04);
    const iterT = rest.shift();
    const iterations = intValue(expectTag(iterT, 0x02));
    if (iterations < 1 || iterations > MAX_ITERATIONS) throw new ImportFailure('unsupported');
    let keyLength = 32;
    let prf = 'sha1';
    for (const t of rest) {
      if (t.tag === 0x02) keyLength = intValue(t.body);
      else if (t.tag === 0x30) {
        const name = PRF_NAMES[oidString(expectTag(children(t.body)[0], 0x06))];
        if (!name) throw new ImportFailure('unsupported');
        prf = name;
      }
    }
    const [encOid, ivT] = children(expectTag(enc, 0x30));
    if (oidString(expectTag(encOid, 0x06)) !== OID_AES256_CBC || keyLength !== 32) throw new ImportFailure('unsupported');
    let iv = expectTag(ivT, 0x04);
    if (iv.length === 14) iv = Buffer.concat([Buffer.from([0x04, 0x0e]), iv]);
    if (iv.length !== 16) throw new ImportFailure('unsupported');
    return cbcDecrypt('aes-256-cbc', pbkdf2Sync(k, salt, iterations, keyLength, prf), iv, ct);
  }
  if (oid === OID_PBE_3DES) {
    const [saltT, iterT] = children(expectTag(params, 0x30));
    const salt = expectTag(saltT, 0x04);
    const iterations = intValue(expectTag(iterT, 0x02));
    if (iterations < 1 || iterations > MAX_ITERATIONS) throw new ImportFailure('unsupported');
    let h = sha1(k, salt);
    for (let i = 1; i < iterations; i++) h = sha1(h);
    const pad = Buffer.alloc(Math.max(0, 20 - salt.length));
    const s = Buffer.concat([salt, pad]);
    const b1 = hmac1(h, s, salt);
    const s1 = hmac1(h, s);
    const b2 = hmac1(h, s1, salt);
    const m = Buffer.concat([b1, b2]);
    return cbcDecrypt('des-ede3-cbc', m.subarray(0, 24), m.subarray(32, 40), ct);
  }
  throw new ImportFailure('unsupported');
}

type KeyKind = 'aes' | '3des';

export const openFirefoxKeys: OpenFirefoxKeys = async (profile: DetectedProfile, primaryPassword: string | undefined, ctx: ReadContext): Promise<FirefoxKeys> => {
  const db = await openDbCopy(join(profile.path, 'key4.db'), ctx.tempDir);
  const table = new Map<string, Buffer>();
  try {
    const [globalSalt, item2, ...rows] = nssKeyRows(db);

    const k = createHash(globalSalt.length === 48 ? 'sha384' : 'sha1')
      .update(globalSalt).update(Buffer.from(primaryPassword ?? '', 'utf8')).digest();
    const check = decryptEntry(item2, k);
    if (!check || check.toString('latin1') !== 'password-check') {
      throw new ImportFailure(primaryPassword ? 'primary-wrong' : 'primary-required');
    }

    for (let i = 0; i < rows.length; i += 2) {
      try {
        const a11 = rows[i];
        const id = rows[i + 1];
        const key = decryptEntry(a11, k);
        if (!key) continue;
        if (key.length === 32) table.set(`${id.toString('hex')}:aes`, key);
        else if (key.length === 24) table.set(`${id.toString('hex')}:3des`, key);
      } catch { /* Skip unreadable rows. */ }
    }
  } finally {
    closeDbCopy(db);
  }
  if (table.size === 0) throw new ImportFailure('unsupported');

  return {
    decrypt(base64: string): Buffer | null {
      try {
        const [idT, algT, ctT] = children(expectTag(readTlv(Buffer.from(base64, 'base64'), 0), 0x30));
        const keyId = expectTag(idT, 0x04);
        const [oidT, ivT] = children(expectTag(algT, 0x30));
        const oid = oidString(expectTag(oidT, 0x06));
        const iv = expectTag(ivT, 0x04);
        const ct = expectTag(ctT, 0x04);
        const kind: KeyKind | null = oid === OID_AES256_CBC ? 'aes' : oid === OID_3DES_CBC ? '3des' : null;
        if (!kind) return null;
        const key = table.get(`${keyId.toString('hex')}:${kind}`);
        if (!key) return null;
        const out = cbcDecrypt(kind === 'aes' ? 'aes-256-cbc' : 'des-ede3-cbc', key, iv, ct);
        return out ? Buffer.from(out) : null;
      } catch {
        return null;
      }
    },
  };
};
