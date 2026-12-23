/**
 * The host generates a 16-character access password (80 bits) from the pairing alphabet. Users cannot choose one.
 * The main process (creation, storage, copy confirmation) and gateway (verification) share these functions.
 * Compare SHA-256 hashes of uppercase alphanumerics. Slow hashing adds little protection for 80 uniformly random bits.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CODE_ALPHABET, normalizePairCode } from './shared';

export const ACCESS_PASSWORD_LENGTH = 16;

/** Stored separately in remote/access-password.json. Clearing sets hash and setAt to null and preserves the monotonic generation. */
export interface AccessPasswordFile { version: 1; generation: number; hash: string | null; setAt: string | null }

/** Generate 16 normalized characters. Since 32 divides 256 evenly, sampling is unbiased. */
export function newAccessPassword(): string {
  const bytes = randomBytes(ACCESS_PASSWORD_LENGTH);
  let out = '';
  for (const byte of bytes) out += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return out;
}

/** Display hyphenated groups of four (ABCD-EFGH-JKLM-NPQR). Ignore hyphens, spaces and case on input. */
export function groupAccessPassword(text: string): string {
  const plain = normalizePairCode(text);
  return plain.match(/.{1,4}/g)?.join('-') ?? plain;
}

export function accessPasswordHash(text: string): string {
  return createHash('sha256').update(`lair-access-password:${normalizePairCode(text)}`).digest('hex');
}

export function sameAccessHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
