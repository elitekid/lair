// Shared UI helpers follow original Lair relative time, elapsed time and sidebar date grouping rules. Use the current UI language.
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/common.js';
import { t as fpText } from '../shared/i18n/file-preview.js';

const messageJumps = new WeakMap<Element, number>();

export function messageJumpAt(scroller: Element): number {
  return messageJumps.get(scroller) ?? 0;
}

export function flashMessage(element: HTMLElement): void {
  const scroller = element.closest('.chat-container');
  if (scroller) messageJumps.set(scroller, performance.now());
  element.classList.add('lair-msg-flash');
  window.setTimeout(() => element.classList.remove('lair-msg-flash'), 1600);
}

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Strip remote call error prefixes to leave only user-facing text. */
export function messageOf(reason: unknown): string {
  let message = reason instanceof Error ? reason.message : String(reason);
  let previous: string;
  do {
    previous = message;
    message = message.trim().replace(/^Error invoking remote method (?:'[^']*'|"[^"]*"):\s*/, '').replace(/^Error:\s*/, '')
      .replace(/^LAIR_SEND_REJECTED:\s*/, '').replace(/^LAIR_STALE:\s*/, '')
      // Unknown or missing results in remote windows
      .replace(/^LAIR_REMOTE_(?:NOT_RECEIVED|UNKNOWN):\s*/, '')
      // Machine-readable prefix for UI checks via screenCodeOf in src/shared/i18n/wire.ts
      .replace(/^LAIR_CODE:[a-z][a-z0-9-]{0,40}:/, '');
  } while (message !== previous);
  return message;
}

/** Attachment tooltip. A stored copy's recorded path is inside the app data and can name an earlier folder, so only an original shows its path. */
export function attachmentTitle(attachment: { name: string; mode: string; path: string }): string {
  return attachment.mode === 'copy' ? attachment.name : `${attachment.name}\n${attachment.path}`;
}

/** File size for library cards and older history settings. Return empty for zero or unknown sizes. */
export function formatSize(bytes: number | null | undefined): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
}

function toMs(input: unknown): number | null {
  if (input == null || input === '') return null;
  const value = input instanceof Date ? input.getTime() : typeof input === 'number' ? input : Date.parse(String(input));
  return Number.isFinite(value) ? value : null;
}

/** Relative time formatting rules. */
export function formatRelativeTime(input: unknown, nowMs = Date.now(), options?: { inline?: boolean }): string {
  const ts = toMs(input);
  if (ts == null) return '';
  const inline = options?.inline === true;
  const diff = nowMs - ts;
  if (diff < 60_000) return t(inline ? 'common.time.justNowInline' : 'common.time.justNow');
  const min = Math.floor(diff / 60_000);
  if (min < 60) return t('common.time.minutesAgo', { n: min });
  const hr = Math.floor(diff / 3_600_000);
  if (hr < 24) return t('common.time.hoursAgo', { n: hr });
  const now = new Date(nowMs);
  const then = new Date(ts);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startThen = new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime();
  const dayDiff = Math.round((startToday - startThen) / 86_400_000);
  if (dayDiff === 1) return t(inline ? 'common.time.yesterdayInline' : 'common.time.yesterday');
  if (dayDiff > 1 && dayDiff < 7) return t('common.time.daysAgo', { n: dayDiff });
  return t('common.time.monthDay', { month: then.getMonth() + 1, day: then.getDate() });
}

/** Elapsed time formatting rules. */
export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (total < 60) return t('common.elapsed.seconds', { s: total });
  const totalMin = Math.floor(total / 60);
  if (totalMin < 60) {
    const s = total % 60;
    return s > 0 ? t('common.elapsed.minutesSeconds', { m: totalMin, s }) : t('common.elapsed.minutes', { m: totalMin });
  }
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? t('common.elapsed.hoursMinutes', { h, m }) : t('common.elapsed.hours', { h });
}

/** Uncategorized sidebar date groups use stable codes with localized titles. */
export type DateBucketCode = 'today' | 'yesterday' | 'week' | 'month' | 'older';
export const DATE_BUCKET_ORDER: readonly DateBucketCode[] = ['today', 'yesterday', 'week', 'month', 'older'];
export function dateBucketLabel(code: DateBucketCode): string { return t(`common.dateBucket.${code}`); }
export function dateBucket(updatedAt: string): DateBucketCode {
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const d = new Date(updatedAt);
  const startThat = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const day = 86_400_000;
  const diff = startToday - startThat;
  if (diff <= 0) return 'today';
  if (diff === day) return 'yesterday';
  if (diff < 7 * day) return 'week';
  if (diff < 30 * day) return 'month';
  return 'older';
}

/** Conversation date divider labels for today, yesterday or a date. */
export function dateKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
export function dateLabel(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(now) - start(d)) / 86_400_000);
  if (diff === 0) return t('common.time.today');
  if (diff === 1) return t('common.time.yesterday');
  return d.toLocaleDateString(uiLocale(), { year: now.getFullYear() === d.getFullYear() ? undefined : 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
}

// Creating formatters per bubble is costly in large conversations. Output matches toLocale*String.
// Use en-GB for 24-hour time regardless of language. Cache full time formatters per language since the UI language can change.
const clockFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const fullFormats = new Map<string, Intl.DateTimeFormat>();
function fullFormat(): Intl.DateTimeFormat {
  const language = uiLanguage();
  let format = fullFormats.get(language);
  if (!format) { format = new Intl.DateTimeFormat(uiLocale(language), { dateStyle: 'long', timeStyle: 'short' }); fullFormats.set(language, format); }
  return format;
}

/** Time element for a conversation message. */
export function timeElement(iso: string | undefined, extraTitle = ''): HTMLTimeElement | null {
  const ts = toMs(iso);
  if (ts == null) return null;
  const d = new Date(ts);
  const time = node('time', 'msg-time', clockFormat.format(d));
  time.dateTime = d.toISOString();
  const full = fullFormat().format(d);
  time.title = extraTitle ? `${full}\n${extraTitle}` : full;
  return time;
}

export function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

/** Abbreviate token counts from 10,000 upward in Korean ten-thousands or English thousands (19K). */
export function tokenLabel(value: number): string {
  if (value < 10_000) return value.toLocaleString(uiLocale());
  if (uiLanguage() !== 'ko') return new Intl.NumberFormat(uiLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(value);
  return fpText('filePreview.tokenMan', { n: (Math.round(value / 1000) / 10).toLocaleString(uiLocale()) });
}
