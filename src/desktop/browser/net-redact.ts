// Network record redaction.
import { redact } from '../../backend/diagnostics';
import { redactProviderKeys } from '../../backend/provider-accounts';

const SECRET_QUERY = /^(?:(?:[\w-]*[_-])?(?:token|key|secret|auth|authorization|session|sessionid|sid|code|sig|signature|credential|otp|jwt|password|passwd|passcode|pwd|pass|apikey)|(?:access|refresh|id)token|(?:auth|authorization|verification)code|clientsecret)$/i;
const QUERY_PAIR = /(^|&)([^=&\s]+)=[^&]*/g;
const PIN_NAME = /(?:^|[_.-])pin(?:$|[_.-])/i;
const SECRET_NAME = /token|secret|key|session|auth|password|passwd|pwd|credential|cookie|code|sig|otp|jwt|bearer/i;
const secretBodyName = (name: string): boolean => SECRET_NAME.test(name) || PIN_NAME.test(name);
const SECRET_HEADERS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);
export const NET_BODY_FETCH = 1024 * 1024;
/** Check NET_BODY_FETCH in UTF-8 bytes. Skip byte counting for lengths at most one third of the limit. */
export const overNetLimit = (text: string): boolean => text.length > NET_BODY_FETCH || text.length > NET_BODY_FETCH / 3 && Buffer.byteLength(text) > NET_BODY_FETCH;
/** URL headers requiring username, password and sensitive query redaction. */
export const addressHeaderName = (name: string): boolean => /^(?:location|referer|referrer)$/i.test(name);
/** Original header names whose entire values require masking. */
export const secretHeaderName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return SECRET_HEADERS.has(lower) || SECRET_NAME.test(lower);
};

/** Mask sensitive query values while preserving the remaining URL spelling. */
export function redactUrlQuery(url: string): string {
  const query = url.indexOf('?');
  if (query < 0) return url;
  const fragment = url.indexOf('#');
  if (fragment >= 0 && fragment < query) return url;
  const end = fragment < 0 ? url.length : fragment;
  const masked = url.slice(query + 1, end).replace(QUERY_PAIR, (pair, separator: string, name: string) => {
    let decoded = name;
    if (name.includes('%')) {
      try { decoded = decodeURIComponent(name); } catch { /* Check the original name on malformed escapes. */ }
    }
    return SECRET_QUERY.test(decoded) ? separator + name + '=***' : pair;
  });
  return url.slice(0, query + 1) + masked + url.slice(end);
}

/** For AI URLs, also mask connected account keys while preserving formatting. */
export const redactAgentUrl = (url: string): string => redactProviderKeys(redactUrlQuery(url));

/** Apply URL and body masking to AI tab titles, including likely secrets, email and user folder paths. */
export const redactAgentTitle = (title: string): string => redactText(redactUrlQuery(title));

/** Mask URL credentials and sensitive query values. */
export function redactUrl(url: string): string {
  const masked = redactUrlQuery(url);
  try {
    const parsed = new URL(masked);
    parsed.username = '';
    parsed.password = '';
    return redactText(parsed.toString());
  } catch { return redactText(masked); }
}
const PASSWORD_QUERY = /([?&](?:[^=&#\s]*(?:password|passwd|passcode|pwd)[^=&#\s]*|pass)=)[^&#\s]*/gi;
/** For history and stored tabs, mask query values with *** for names containing password, passwd, passcode or pwd or exactly pass. Preserve compass. Match text for schemeless titles. */
export const redactPasswordQuery = (url: string): string => url.replace(PASSWORD_QUERY, '$1***');
export const redactText = (text: string): string => redact(redactProviderKeys(text)).text;
/** Mask only connected account keys across all AI-bound text. */
export const redactAgentText = (text: string): string => redactProviderKeys(text);

/** For manual and AI attachments, mask connected account keys before truncating to the backend's 1 MiB limit to allow for expansion. */
export const redactAttachText = (text: string): string => redactProviderKeys(text).slice(0, 1024 * 1024).replace(/[\uD800-\uDBFF]$/, '');

/** Mask URL credentials and the values of sensitively named query and #a=b fragment parameters in network records. */
export function redactNetUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    for (const key of [...new Set([...parsed.searchParams.keys()])]) if (SECRET_NAME.test(key)) parsed.searchParams.set(key, '***');
    if (parsed.hash.includes('=')) {
      const fragment = new URLSearchParams(parsed.hash.slice(1));
      for (const key of [...new Set([...fragment.keys()])]) if (SECRET_NAME.test(key)) fragment.set(key, '***');
      parsed.hash = fragment.toString();
    }
    return redactText(parsed.toString());
  } catch {
    return redactText(url.replace(/([?&#][^=&#\s]*(?:token|secret|key|session|auth|password|code|sig)[^=&#\s]*=)[^&#\s]*/gi, '$1***'));
  }
}
/** Determine sensitivity and URL handling from the caller's original header name. */
export function redactHeaderValue(name: string, value: string): string {
  if (secretHeaderName(name)) return '***';
  if (addressHeaderName(name)) return redactNetUrl(value);
  return redactText(value);
}
export const headerLines = (headers: Record<string, string> | undefined): string[] =>
  Object.entries(headers ?? {}).map(([name, value]) => `  ${redactText(name)}: ${redactHeaderValue(name, value)}`);
function maskJson(value: unknown, redactRegistered: (text: string) => string, depth = 0): unknown {
  if (depth > 12) return '***';
  if (Array.isArray(value)) return value.slice(0, 200).map(item => maskJson(item, redactRegistered, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
      out[redactRegistered(key)] = secretBodyName(key) ? '***' : maskJson(item, redactRegistered, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return redact(redactRegistered(value)).text;
  if (typeof value === 'number') {
    const text = String(value);
    const masked = redactRegistered(text);
    return masked === text ? value : masked;
  }
  return value;
}
const SECRET_PAIR = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z0-9_.-]*(?:token|secret|key|session|auth|password|passwd|pwd|credential|cookie|code|sig|otp|jwt|bearer)[A-Za-z0-9_.-]*|(?:[A-Za-z0-9_.-]*[_.-])?pin(?:[_.-][A-Za-z0-9_.-]*)?)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;&}\])]+)/gi;
const SECRET_LIKE_NAME = /<\/?([A-Za-z_][\w:.-]*)|([A-Za-z_][\w:.-]*)\s*=|["']([^"'\n]{1,80})["']\s*:/g;
/** Check for sensitive names in tags, attributes, name= or quoted JSON keys. */
function hasSecretLikeName(text: string): boolean {
  for (const match of text.matchAll(SECRET_LIKE_NAME)) {
    const name = match[1] ?? match[2] ?? match[3] ?? '';
    if (secretBodyName(name)) return true;
  }
  return false;
}

function maskMultipart(text: string, mime: string, maskText: (value: string) => string): string | null {
  const match = /;\s*boundary\s*=\s*(?:"([^"\r\n]+)"|([^;\s"]+))/i.exec(mime);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) return null;
  const marker = '--' + boundary;
  const escaped = marker.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp('(\\r?\\n' + escaped + '(?:--)?)(?=\\r?\\n|$)'));
  if (parts[0] !== '' && !parts[0]?.startsWith(marker + '\r\n') && !parts[0]?.startsWith(marker + '\n')) return null;
  if (parts.length < 3 || !parts.at(-2)?.endsWith(marker + '--')) return null;

  const masked: string[] = [];
  for (let index = 0; index < parts.length - 1; index += 2) {
    const part = parts[index]!;
    const separator = /\r?\n\r?\n/.exec(part);
    if (!separator) return null;
    const headers = part.slice(0, separator.index);
    const disposition = /^content-disposition:[ \t]*form-data[ \t]*(;[^\r\n]*)/im.exec(headers);
    const params = disposition?.[1]?.matchAll(/;[ \t]*([\w-]+)[ \t]*=[ \t]*(?:"([^"]*)"|([^; \t]+))/g);
    const name = params && Array.from(params).find(param => param[1]?.toLowerCase() === 'name');
    if (!name) return null;
    const start = separator.index + separator[0].length;
    masked.push(maskText(part.slice(0, start)), secretBodyName(name[2] ?? name[3] ?? '') ? '***' : maskText(part.slice(start)), parts[index + 1]!);
  }
  return masked.join('') + maskText(parts.at(-1)!);
}
/**
 * Mask complete request and response bodies by field name in recursive JSON and forms or by key-value patterns in text. Omit bodies over 1 MB.
 * Omit malformed JSON, sensitive names outside name=value in XML or HTML and unparseable truncated bodies by returning null.
 */
export function redactNetBody(text: string, mime: string, truncated = false, redactTabSecrets?: (text: string) => string): string | null {
  if (Buffer.byteLength(text) > NET_BODY_FETCH) return null;
  const redactRegistered = (value: string): string => redactProviderKeys(redactTabSecrets?.(value) ?? value);
  const maskText = (value: string): string => redact(redactRegistered(value)).text;
  const wholeTab = (value: string): string => redactTabSecrets?.(value) ?? value; // Each value already masks account keys. Recheck only tab secrets across the full text.
  if (/^multipart\/form-data(?:\s*;|\s*$)/i.test(mime.trim())) return truncated ? null : maskMultipart(text, mime, maskText);
  const trimmed = text.trim();
  const jsonKind = /json/i.test(mime) || /^[[{]/.test(trimmed);
  if (jsonKind) {
    try { return wholeTab(JSON.stringify(maskJson(JSON.parse(trimmed), redactRegistered))); } catch { return null; /* Omit malformed JSON without falling back to name patterns. */ }
  }
  const formKind = /x-www-form-urlencoded/i.test(mime) || /^[^\s=&<]+=[^\s]*$/.test(trimmed);
  if (formKind) {
    try {
      const out = new URLSearchParams();
      for (const [key, value] of new URLSearchParams(trimmed)) out.append(redactRegistered(key), secretBodyName(key) ? '***' : maskText(value));
      return wholeTab(out.toString());
    } catch { /* Form parsing failed. */ }
  }
  if (truncated) return null;
  // Decode escaped names such as \\uXXXX and &#..; before checking sensitivity.
  const unescaped = text.replace(/\\u([0-9a-f]{4})/gi, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16))))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Math.min(0x10ffff, Number(dec))));
  if ((/^</.test(trimmed) || /xml|html/i.test(mime)) && (hasSecretLikeName(text) || hasSecretLikeName(unescaped))) return null;
  const replaced = unescaped.replace(SECRET_PAIR, (_all, quote: string, _name: string, sep: string) => `${quote}MASKED${quote}${sep}***`);
  if (hasSecretLikeName(replaced)) return null;
  const masked = maskText(unescaped.replace(SECRET_PAIR, (_all, quote: string, name: string, sep: string) => `${quote}${name}${quote}${sep}***`));
  if (/bearer\s+[A-Za-z0-9._~+/-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/i.test(masked)) return null;
  return masked;
}
