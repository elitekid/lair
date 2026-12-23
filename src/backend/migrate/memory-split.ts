// Pure memory splitter shared by files and pasted text. Map input text to entries.
// No filesystem or model calls. Deterministic output lets clients resubmit pasted text and match keys without server state.
// Keep regex work linear with line anchors and no nested backtracking repetitions. Use string methods for long lines (up to 256 KiB per pass).
// Keep suspected non-memory items as noise for manual selection.
import { normalizeMemoryText } from '../../shared/common-memory';
import { MIGRATE_RUN_LIMITS } from '../../shared/requests/migrate';

export interface MemorySplitItem {
  /** Join lines with spaces as in storage. Truncate at 2,000 characters. Entries over 500 still require editing before selection. */
  text: string;
  /** Source section name (up to 80 characters). */
  section?: string;
  /** Possible non-memory text. */
  noise?: true;
}

export interface MemorySplitResult {
  items: MemorySplitItem[];
  /** Nonempty lines excluded outside code fences. */
  dropped: number;
  /** Truncated after 200 entries. */
  more: boolean;
}

/** Entry text capacity in UTF-16 units. */
const TEXT_CAP = 2000;
const SECTION_CAP = 80;
/** Maximum length for a standalone 'Title:' section heading. */
const TITLE_MAX = 40;
const JSON_FIELDS = ['memory', 'content', 'text', 'fact', 'value'] as const;

const LINE_BREAK = /\r\n|\r|\n/;
/** Date or unknown prefix starting an entry ([unknown], [YYYY-MM-DD], [YYYY-MM-DD HH:mm]). */
const DATE_HEAD = /^\[(?:unknown|[0-9][0-9./:TZ -]{3,30})\]/i;
const NUMBER_HEAD = /^[0-9]{1,3}[.)]\s+/;
const UNKNOWN_HEAD = /^\[unknown\]\s*[-–—:]?\s*/i;
const BOUNDARY_CHARS = '-–—*=_';

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** If fenced text accounts for at least half the input, return only the contents and classify them again without the wrapper. */
function unwrapFence(input: string): { text: string; dropped: number } {
  if (!input.includes('```') && !input.includes('~~~')) return { text: input, dropped: 0 };
  const inside: string[] = [];
  let insideChars = 0;
  let outsideChars = 0;
  let dropped = 0;
  let blocks = 0;
  let fence: string | undefined;
  for (const line of input.split(LINE_BREAK)) {
    const head = line.trimStart();
    const mark = head.startsWith('```') ? '```' : head.startsWith('~~~') ? '~~~' : undefined;
    if (fence === undefined) {
      if (mark) {
        fence = mark;
        blocks += 1;
        if (inside.length) inside.push('');
        continue;
      }
      outsideChars += line.length + 1;
      if (line.trim() !== '') dropped += 1;
    } else {
      if (mark === fence && head.slice(3).trim() === '') { fence = undefined; continue; }
      inside.push(line);
      insideChars += line.length + 1;
    }
  }
  if (blocks === 0 || insideChars === 0 || insideChars * 2 < insideChars + outsideChars) return { text: input, dropped: 0 };
  return { text: inside.join('\n'), dropped };
}

/** Possible noise includes prompts ending in a colon, empty memory notices, redacted-only values and completeness statements. */
function noiseOf(text: string): boolean {
  if (text.endsWith(':') || text.endsWith('：')) return true;
  const lower = text.toLowerCase();
  // The Korean terms below match sample exports from other apps and are independent of UI wording.
  if (lower.includes('no stored memories') || lower.includes('no saved memories') || text.includes(/* i18n-keep: Sample export phrase from another app. */ '저장된 기억이 없')) return true;
  if (/^(?:[^:：\n]{0,80}[:：])?[^a-z0-9가-힣]*redacted[^a-z0-9가-힣]*$/.test(lower)) return true; // i18n-keep: Hangul syllable range.
  if (text.length <= 200 && (lower.includes('complete set') || lower.includes('complete list') || text.includes(/* i18n-keep: Sample export phrase from another app. */ '전부입니다') || text.includes(/* i18n-keep: Sample export phrase from another app. */ '모두입니다'))) return true;
  return false;
}

/** Is the line a separator like ---, –––, *** or ===? */
function isBoundary(trimmed: string): boolean {
  if (trimmed.length < 3 || !BOUNDARY_CHARS.includes(trimmed[0]!)) return false;
  const first = trimmed[0]!;
  for (let at = 1; at < trimmed.length; at += 1) if (trimmed[at] !== first) return false;
  return true;
}

/** Return the section name for a # heading (empty if unnamed), otherwise undefined. */
function headingOf(trimmed: string): string | undefined {
  if (trimmed[0] !== '#') return undefined;
  let level = 0;
  while (trimmed[level] === '#') level += 1;
  if (level > 6 || (trimmed[level] !== ' ' && trimmed[level] !== '\t')) return undefined;
  let name = trimmed.slice(level).trim();
  while (name.endsWith('#')) name = name.slice(0, -1);
  return name.trim();
}

/** Standalone **title** or __title__ with an optional trailing colon. */
function boldTitleOf(trimmed: string): string | undefined {
  for (const mark of ['**', '__']) {
    if (!trimmed.startsWith(mark)) continue;
    const body = trimmed.endsWith(':') || trimmed.endsWith('：') ? trimmed.slice(0, -1) : trimmed;
    if (body.length <= mark.length * 2 || !body.endsWith(mark)) continue;
    const inner = body.slice(mark.length, -mark.length).trim();
    if (inner !== '' && !inner.includes(mark)) return inner;
  }
  return undefined;
}

/** Short standalone Title: line with a colon only at the end. */
function colonTitleOf(trimmed: string): string | undefined {
  if (!(trimmed.endsWith(':') || trimmed.endsWith('：'))) return undefined;
  const name = trimmed.slice(0, -1).trim();
  if (name === '' || name.length > TITLE_MAX || name.includes(':') || name.includes('：')) return undefined;
  return name;
}

/** Strip list markers (-, *, •, 1., 1), [date]) or return undefined for non-list lines. Strip [unknown] - but retain actual date prefixes. */
function markerOf(trimmed: string): string | undefined {
  let rest: string | undefined;
  const first = trimmed[0];
  if ((first === '-' || first === '*' || first === '•') && (trimmed[1] === ' ' || trimmed[1] === '\t')) rest = trimmed.slice(1).trim();
  else {
    const numbered = NUMBER_HEAD.exec(trimmed);
    if (numbered) rest = trimmed.slice(numbered[0].length).trim();
    else if (DATE_HEAD.test(trimmed)) rest = trimmed;
  }
  if (rest === undefined || rest === '') return undefined;
  const unknown = UNKNOWN_HEAD.exec(rest);
  return unknown ? rest.slice(unknown[0].length).trim() || undefined : rest;
}

/** Without JSON samples, accept only string arrays, object arrays (memory/content/text/fact/value) and objects keyed by section. Return undefined otherwise. */
function fromJson(text: string): Array<{ text: string; section?: string }> | undefined {
  const head = text.trimStart()[0];
  if (head !== '[' && head !== '{') return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  const out: Array<{ text: string; section?: string }> = [];
  const take = (entry: unknown, section?: string): void => {
    if (out.length > MIGRATE_RUN_LIMITS.memoryCandidates * 4) return;
    if (typeof entry === 'string') { out.push({ text: entry, ...(section ? { section } : {}) }); return; }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return;
    for (const field of JSON_FIELDS) {
      const found = (entry as Record<string, unknown>)[field];
      if (typeof found === 'string') { out.push({ text: found, ...(section ? { section } : {}) }); return; }
    }
    // Without known fields, retain string fields as key: value to avoid silent loss. Skip deeper nesting.
    for (const [key, found] of Object.entries(entry as Record<string, unknown>)) {
      if (typeof found === 'string' && found.trim()) out.push({ text: `${key}: ${found}`, ...(section ? { section } : {}) });
    }
  };
  if (Array.isArray(value)) for (const entry of value) take(entry);
  else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const section = clip(key.trim(), SECTION_CAP);
      if (Array.isArray(entry)) for (const inner of entry) take(inner, section);
      else take(entry, section);
    }
  }
  return out.length ? out : undefined;
}

/** Split memory text into entries. */
export function splitMemoryText(input: string): MemorySplitResult {
  const unwrapped = unwrapFence(input);
  const items: MemorySplitItem[] = [];
  const seen = new Set<string>();
  let more = false;

  const collect = (raw: string, section?: string): void => {
    const text = normalizeMemoryText(clip(raw, TEXT_CAP));
    if (text === undefined || seen.has(text)) return;
    if (items.length >= MIGRATE_RUN_LIMITS.memoryCandidates) { more = true; return; }
    seen.add(text);
    const name = section ? clip(section, SECTION_CAP) : undefined;
    items.push({ text, ...(name ? { section: name } : {}), ...(noiseOf(text) ? { noise: true as const } : {}) });
  };

  const json = fromJson(unwrapped.text);
  if (json) {
    for (const entry of json) collect(entry.text, entry.section);
    return { items, dropped: unwrapped.dropped, more };
  }

  // Widen with as to preserve the declared type because the closures below mutate these values after narrowing to undefined.
  let section = undefined as string | undefined;
  let current = undefined as string[] | undefined;
  let currentSection = undefined as string | undefined;
  let size = 0;
  const flush = (): void => {
    if (current) collect(current.join(' '), currentSection);
    current = undefined;
    size = 0;
  };
  const add = (part: string): void => {
    if (size >= TEXT_CAP || !current) return;
    const piece = clip(part, TEXT_CAP);
    current.push(piece);
    size += piece.length + 1;
  };
  const open = (first: string): void => {
    current = [];
    currentSection = section;
    size = 0;
    add(first);
  };

  for (const line of unwrapped.text.split(LINE_BREAK)) {
    const trimmed = line.trim();
    if (trimmed === '' || isBoundary(trimmed)) { flush(); continue; }
    const marker = markerOf(trimmed);
    const title = headingOf(trimmed) ?? (marker === undefined ? boldTitleOf(trimmed) ?? colonTitleOf(trimmed) : undefined);
    if (title !== undefined) {
      flush();
      section = title === '' ? undefined : clip(title, SECTION_CAP);
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (marker !== undefined && (indent < 2 || current === undefined)) { flush(); open(marker); continue; }
    // Append indented markers and nonempty lines to the open entry. Otherwise start one entry per paragraph.
    if (current) add(marker ?? trimmed);
    else open(trimmed);
  }
  flush();
  return { items, dropped: unwrapped.dropped, more };
}
