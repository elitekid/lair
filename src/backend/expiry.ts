// Pure expiration checks. Always take time as an argument and import nothing.
// Store only UTC ISO timestamps. An entry expires when now >= expiresAt at read time.

/** Missing or unreadable expiration times count as unexpired. now is in milliseconds. */
export function isExpired(expiresAt: string | null | undefined, now: number): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && now >= at;
}

const WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/;

/** Validate calendar dates and times without rolling over invalid values such as February 30 or hour 25. */
function validParts(year: number, month: number, day: number, hour: number, minute: number): boolean {
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day && hour < 24 && minute < 60;
}

/**
 * Convert expiration text to UTC ISO. Accept ISO with an explicit offset or Z,
 * local `YYYY-MM-DD HH:MM` (or T separator), and date-only `YYYY-MM-DD` at 23:59 local time.
 * Return undefined for unreadable or invalid calendar values.
 */
export function parseExpiry(raw: string): string | undefined {
  const text = raw.trim();
  const zoned = WITH_OFFSET.exec(text);
  if (zoned) {
    const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map(at => Number(zoned[at] ?? 0));
    if (!validParts(year, month, day, hour, minute) || second > 59) return undefined;
    const zone = zoned[8].toUpperCase();
    const offset = zone === 'Z' ? 'Z' : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
    const millis = (zoned[7] ?? '').slice(0, 3).padEnd(3, '0');
    const at = Date.parse(`${zoned[1]}-${zoned[2]}-${zoned[3]}T${zoned[4]}:${zoned[5]}:${String(second).padStart(2, '0')}.${millis}${offset}`);
    return readable(at);
  }
  const local = LOCAL.exec(text);
  if (!local) return undefined;
  const [year, month, day] = [1, 2, 3].map(at => Number(local[at]));
  const hour = local[4] === undefined ? 23 : Number(local[4]);
  const minute = local[5] === undefined ? 59 : Number(local[5]);
  if (!validParts(year, month, day, hour, minute)) return undefined;
  const at = new Date(year, month - 1, day, hour, minute);
  const same = at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day && at.getHours() === hour && at.getMinutes() === minute;
  return same ? readable(at.getTime()) : undefined;
}

/**
 * UTC ISO output must round-trip through parseExpiry for consistent storage, restoration and result comparison. Beyond year 9999 the format becomes '+010000-…'.
 * Reject that range and years before 1000, since offset conversion can produce years like '0099-…' that Date.UTC interprets in the 1900s.
 */
export const MIN_EXPIRY_MS = Date.UTC(1000, 0, 1);
export const MAX_EXPIRY_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
function readable(ms: number): string | undefined {
  return Number.isFinite(ms) && ms >= MIN_EXPIRY_MS && ms <= MAX_EXPIRY_MS ? new Date(ms).toISOString() : undefined;
}

const two = (value: number): string => String(value).padStart(2, '0');

/** Show local date, time and zone on the approval card. Return undefined for unreadable values. */
export function localExpiryText(raw: string): string | undefined {
  const iso = parseExpiry(raw);
  if (!iso) return undefined;
  const at = new Date(iso);
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(at).find(part => part.type === 'timeZoneName')?.value;
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}${zone ? ` ${zone}` : ''}`;
}

/** Append the expiration suffix (~MM-DD HH:MM UTC) to engine memory text. UTC keeps the same request stable across time zone changes and restarts. Leave text unchanged without expiry. */
export function withExpiryNote(text: string, expiresAt: string | null | undefined): string {
  if (!expiresAt) return text;
  const at = new Date(expiresAt);
  if (!Number.isFinite(at.getTime())) return text;
  return `${text} (~${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())} ${two(at.getUTCHours())}:${two(at.getUTCMinutes())} UTC)`;
}
