import { createHmac } from 'node:crypto';

/**
 * Parse and generate TOTP codes (RFC 6238 with RFC 4226 dynamic truncation).
 * Pure functions only. Never include secrets or generated codes in logs, errors or exceptions.
 */

export interface TotpConfig {
  /** Normalized uppercase base32 without spaces, hyphens or '=' padding. */
  secret: string;
  algorithm: 'SHA1' | 'SHA256' | 'SHA512';
  digits: 6 | 7 | 8;
  period: number;
}

export type TotpParse =
  | { ok: true; config: TotpConfig; issuer: string; account: string }
  | { ok: false; reason: 'bad-key' | 'not-totp' };

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ALGORITHMS = ['SHA1', 'SHA256', 'SHA512'] as const;
const NAME_LIMIT = 100;
/** Decoded key length in bytes. Accept 10 bytes (80 bits) for compatibility despite RFC 4226's 160-bit recommendation. */
const KEY_MIN_BYTES = 10;
const KEY_MAX_BYTES = 128;

/** Normalize and decode base32. Return null for invalid characters, empty input or out-of-range length. */
function readBase32(text: string): { secret: string; bytes: number } | null {
  const secret = text.replace(/[\s-]/g, '').toUpperCase().replace(/=+$/, '');
  if (!secret) return null;
  let bits = 0;
  let value = 0;
  let bytes = 0;
  for (const char of secret) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      value &= (1 << bits) - 1;
      bytes += 1;
    }
  }
  if (bytes < KEY_MIN_BYTES || bytes > KEY_MAX_BYTES) return null;
  return { secret, bytes };
}

function decodeBase32(secret: string): Buffer {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of secret) {
    value = (value << 5) | ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

function clip(text: string): string {
  return Array.from(text.trim()).slice(0, NAME_LIMIT).join('');
}

function parseOtpauth(text: string): TotpParse {
  let url: URL;
  try { url = new URL(text); } catch { return { ok: false, reason: 'bad-key' }; }
  if (url.hostname.toLowerCase() !== 'totp') return { ok: false, reason: 'not-totp' };
  const single = (name: string): string | null | undefined => {
    const all = url.searchParams.getAll(name);
    if (all.length > 1) return undefined;
    return all.length ? all[0] : null;
  };
  const secretText = single('secret');
  const issuerParam = single('issuer');
  const algorithmText = single('algorithm');
  const digitsText = single('digits');
  const periodText = single('period');
  if (secretText === undefined || issuerParam === undefined || algorithmText === undefined || digitsText === undefined || periodText === undefined || !secretText) {
    return { ok: false, reason: 'bad-key' };
  }
  const key = readBase32(secretText);
  if (!key) return { ok: false, reason: 'bad-key' };

  let algorithm: TotpConfig['algorithm'] = 'SHA1';
  if (algorithmText !== null) {
    const found = ALGORITHMS.find(name => name === algorithmText.toUpperCase());
    if (!found) return { ok: false, reason: 'bad-key' };
    algorithm = found;
  }
  let digits: TotpConfig['digits'] = 6;
  if (digitsText !== null) {
    if (!/^\d+$/.test(digitsText)) return { ok: false, reason: 'bad-key' };
    const count = Number(digitsText);
    if (count !== 6 && count !== 7 && count !== 8) return { ok: false, reason: 'bad-key' };
    digits = count;
  }
  let period = 30;
  if (periodText !== null) {
    if (!/^\d+$/.test(periodText)) return { ok: false, reason: 'bad-key' };
    period = Number(periodText);
    if (period < 15 || period > 120) return { ok: false, reason: 'bad-key' };
  }

  let label: string;
  try { label = decodeURIComponent(url.pathname.replace(/^\//, '')); } catch { return { ok: false, reason: 'bad-key' }; }
  const colon = label.indexOf(':');
  const labelIssuer = colon >= 0 ? label.slice(0, colon) : '';
  const account = colon >= 0 ? label.slice(colon + 1) : label;
  return { ok: true, config: { secret: key.secret, algorithm, digits, period }, issuer: clip(issuerParam || labelIssuer), account: clip(account) };
}

/** Parse pasted base32 or otpauth://totp into settings. Return not-totp for hotp or other hosts and bad-key for malformed input. */
export function parseTotp(text: string): TotpParse {
  const trimmed = text.trim();
  if (/^otpauth:\/\//i.test(trimmed)) return parseOtpauth(trimmed);
  const key = readBase32(trimmed);
  if (!key) return { ok: false, reason: 'bad-key' };
  return { ok: true, config: { secret: key.secret, algorithm: 'SHA1', digits: 6, period: 30 }, issuer: '', account: '' };
}

/** Zero-padded code for the given time in milliseconds. */
export function totpCode(config: TotpConfig, nowMs: number): string {
  const counter = Math.floor(Math.floor(nowMs / 1000) / config.period);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac(config.algorithm.toLowerCase(), decodeBase32(config.secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** config.digits).padStart(config.digits, '0');
}

/** Seconds until the code changes (1 to period). */
export function secondsLeft(config: TotpConfig, nowMs: number): number {
  const seconds = Math.floor(nowMs / 1000);
  return config.period - (seconds % config.period);
}
