// Device refusal reasons shared by the remote gateway and phone handlers.
// Omit OS codes (ENOENT, ERR_FS_EISDIR, etc.) and their English messages because they may expose host paths.
import { REASON_CODES } from './phone-contract';
import { isWireText, SCREEN_CODES, wire, type WireText } from '../shared/i18n/wire';

/** Phone contract refusal codes and remote gateway extensions. */
export const REFUSAL_CODES: ReadonlySet<string> = new Set([...REASON_CODES, 'password-invalid', 'recovery-invalid', 'password-paused', 'owner-only',
  'identity-rejected', 'throttled', 'registry-blocked', 'screen-off',
  // Forward SCREEN_CODES from src/shared/i18n/wire.ts so remote devices can make the same UI decisions.
  ...SCREEN_CODES]);

/** OS codes indicating a missing target. */
const MISSING = new Set(['ENOENT', 'ENOTDIR']);
/** OS (EACCES) and Node (ERR_FS_EISDIR) code patterns. Their English messages contain host paths. */
const SYSTEM_CODE = /^(E[A-Z0-9]{2,20}|ERR_[A-Z0-9_]{2,60})$/;

/** Keep message intact alongside its i18n wire key and arguments. */
export interface DeviceRefusal { code: string; message: string; detail?: unknown; i18n?: WireText }

/**
 * Preserve contract codes. Map missing targets to not-found and other OS or Node errors to rejected, omitting the original message and detail.
 * For other unknown or absent codes, return rejected with the host message.
 */
export function deviceRefusal(code: unknown, message: string, detail?: unknown, i18n?: unknown): DeviceRefusal {
  const text = isWireText(i18n) ? { i18n } : {};
  if (typeof code === 'string' && REFUSAL_CODES.has(code)) return { code, message, ...(detail === undefined ? {} : { detail }), ...text };
  // Replace the original i18n key with the one for the sanitized OS error message.
  if (typeof code === 'string' && MISSING.has(code)) return { code: 'not-found', message: '대상을 찾지 못했어.', i18n: wire('wireDoor.refuse.targetNotFound') };
  if (typeof code === 'string' && SYSTEM_CODE.test(code)) return { code: 'rejected', message: `연결한 컴퓨터에서 처리하지 못했어(${code}).`, i18n: wire('wireDoor.refuse.hostFailedCode', { code }) };
  return { code: 'rejected', message, ...text };
}

/** Keep phone contract codes in a set to avoid scanning an array on each call. */
const PHONE_CODES: ReadonlySet<string> = new Set(REASON_CODES);

/** Version 2 added a common rules revision check code. Send rejected to v1 peers but retain the original code in receipts. */
const RULES_CODES: ReadonlySet<string> = new Set(['rules-conflict', 'rules-revision-required']);

/** For v1 connections, downgrade v2 codes to rejected while preserving messages and keys. Leave v2 unchanged. */
export function lowerRulesCode(refusal: DeviceRefusal, contract = 1): DeviceRefusal {
  return contract < 2 && RULES_CODES.has(refusal.code) ? { ...refusal, code: 'rejected' } : refusal;
}

/** Map UI-only codes to rejected for phones, preserving messages and keys. Forward other gateway extensions. contract defaults to 1. */
export function phoneRefusal(refusal: DeviceRefusal, contract = 1): DeviceRefusal {
  return lowerRulesCode(SCREEN_CODES.has(refusal.code) && !PHONE_CODES.has(refusal.code) ? { ...refusal, code: 'rejected' } : refusal, contract);
}
