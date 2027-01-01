import { browserNative } from './library-native';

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

interface TotpEntries {
  tpParse(text: string): TotpConfig & { reason: '' | 'bad-key' | 'not-totp'; issuer: string; account: string };
  tpCode(config: TotpConfig, nowMs: number): string;
  tpSecondsLeft(period: number, nowMs: number): number;
}

export function parseTotp(text: string): TotpParse {
  const { reason, secret, algorithm, digits, period, issuer, account } = browserNative<TotpEntries>().tpParse(text);
  return reason ? { ok: false, reason } : { ok: true, config: { secret, algorithm, digits, period }, issuer, account };
}

export function totpCode(config: TotpConfig, nowMs: number): string {
  const code = browserNative<TotpEntries>().tpCode(config, nowMs);
  if (!code) throw new RangeError('Invalid TOTP counter');
  return code;
}

export function secondsLeft(config: TotpConfig, nowMs: number): number {
  return browserNative<TotpEntries>().tpSecondsLeft(config.period, nowMs);
}
