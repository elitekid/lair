// Pure shared memory helpers for the UI and runner. Avoid Node-only modules.

/** Character limits per item and per scope (global and each project separately). */
export const COMMON_MEMORY_LIMITS = { item: 32768, scope: 40000 } as const;
/** Limit for one memory written by an AI or taken from another tool's memory list. */
export const SHORT_MEMORY_LIMIT = 500;

/** Maximum setTimeout delay in milliseconds (signed 32-bit integer) shared by backend and UI timers. */
export const EXPIRY_TIMER_MAX_DELAY_MS = 2147483647;

/** Count Unicode code points instead of code units. */
export const memoryChars = (text: string): number => [...text].length;

/** Trim whitespace and strip control characters but keep line breaks and tabs. Return undefined for empty text. */
export function normalizeMemoryText(text: string): string | undefined {
  const clean = text
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .trim();
  return clean || undefined;
}

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let at = digits.length - 1; at >= 0; at--) {
    let value = digits.charCodeAt(at) - 48;
    if (double) { value *= 2; if (value > 9) value -= 9; }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

const KEY_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/, /\bAIza[0-9A-Za-z_-]{35}/, /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/, /-----BEGIN [A-Z ]*KEY-----/,
];
// After a name and colon or equals sign, treat any value including Korean text as sensitive. After a particle require at least four Latin letters, digits or symbols to avoid matching ordinary password instructions.
const SECRET_VALUE = /(비밀번호|암호|토큰|password|passwd|secret|api[ _-]?key|token)(?:\s*[:=：]\s*['"“‘]?[^\s'"”’]|\s*(?:은|는|이|가|is)\s*['"“]?[A-Za-z0-9!@#$%^&*_+=./~-]{4,})/i;
const RRN = /(?<![\d-])\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[- ]?[1-4]\d{6}(?![\d-])/;
const CARD = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
// Match only Korean mobile (010-1234-5678), area codes (02-123-4567 or 031-123-4567) and international +country code formats. Exclude dates, versions and hashes.
const PHONES = [
  /(?<![\d-])01[016789][- .]?\d{3,4}[- .]?\d{4}(?![\d-])/,
  /(?<![\d-])0(?:2|[3-6]\d)[- .]\d{3,4}[- .]\d{4}(?![\d-])/,
  /(?<![\w-])\+\d{1,3}[- .]?\(?\d{1,4}\)?(?:[- .]?\d{2,4}){2,3}(?![\d-])/,
];

/** The same patterns as data for the native save check. */
export const SENSITIVE_PATTERNS = {
  keys: KEY_PATTERNS.map(pattern => pattern.source).join('|'), secret: SECRET_VALUE.source, rrn: RRN.source,
  card: CARD.source, email: EMAIL.source, phones: PHONES.map(pattern => pattern.source).join('|'),
};
export const SENSITIVE_REASONS = {
  key: '키처럼 보입니다.', token: '토큰처럼 보입니다.', password: '비밀번호처럼 보입니다.', rrn: '주민등록번호처럼 보입니다.',
  card: '카드 번호처럼 보입니다.', email: '이메일 주소가 있습니다.', phone: '전화번호가 있습니다.',
} as const;

/** Return a readable reason for suspected sensitive information or undefined. Prompt again before saving without blocking. */
export function sensitiveReason(text: string): string | undefined {
  if (KEY_PATTERNS.some(pattern => pattern.test(text))) return SENSITIVE_REASONS.key;
  const secret = SECRET_VALUE.exec(text)?.[1].toLowerCase();
  if (secret) return SENSITIVE_REASONS[/token|토큰/.test(secret) ? 'token' : /secret|api/.test(secret) ? 'key' : 'password'];
  if (RRN.test(text)) return SENSITIVE_REASONS.rrn;
  for (const found of text.matchAll(CARD)) {
    const digits = found[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return SENSITIVE_REASONS.card;
  }
  if (EMAIL.test(text)) return SENSITIVE_REASONS.email;
  if (PHONES.some(pattern => pattern.test(text))) return SENSITIVE_REASONS.phone;
  return undefined;
}

/**
 * Candidate lines accept Korean and English global, project and session (conversation) scopes. Backend memory-context.ts separates scope from text.
 * Optional [~expiry] follows the scope. Groups capture scope, expiry text (undefined without brackets) and content. Backend expiry.ts parses the timestamp.
 */
export const CANDIDATE_LINE = /^\s*(?:[-*•·]\s+)?(?:\*\*|__)?\s*(전역|프로젝트|이 대화|대화|규칙|global|project|session|conversation|rules)\s*(?:\[\s*~\s*([^\]]*?)\s*\])?\s*(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(.*)$/i;

/** Check for a Korean or English memory candidate prefix such as global:, project: or conversation:. */
export function hasCandidatePrefix(line: string): boolean {
  return CANDIDATE_LINE.test(line);
}
