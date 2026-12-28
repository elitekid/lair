// Follow-up suggestions and result reports at the end of a reply.
// The runtime extracts blocks and the UI hides them while streaming using the same parser and markers from src/shared/reply-blocks.ts.
// Extend the existing suggestion extraction rules to distinguish reports and fenced code.
import type { AgentReport } from '../shared/contracts';
import { hasCandidatePrefix } from '../shared/common-memory';
import { MEMORY_DELIM, NEXT_DELIM, REPORT_DELIM, REPORT_HEADINGS, RETIRED_REPORT_HEADINGS } from '../shared/reply-blocks';

const DELIMS = [NEXT_DELIM, REPORT_DELIM, MEMORY_DELIM];
// Match headings case-insensitively and allow optional spaces within them.
const label = (word: string) => new RegExp(`^(?:\\*\\*|__)?\\s*${word.split(' ').join('\\s*')}\\s*(?:\\*\\*|__)?\\s*[:：]\\s*(?:\\*\\*|__)?\\s*`, 'i');
// A null field marks a retired heading whose lines are removed from the body and not kept.
const REPORT_LABELS: Array<[keyof AgentReport | null, RegExp]> = [
  ...Object.values(REPORT_HEADINGS).flatMap(headings =>
    (Object.keys(headings) as Array<keyof AgentReport>).map((field): [keyof AgentReport, RegExp] => [field, label(headings[field])])),
  ...RETIRED_REPORT_HEADINGS.map((word): [null, RegExp] => [null, label(word)]),
];

// Allow stray punctuation such as `</` in `</<<<LAIR_REPORT>>>`. Exclude letters, whitespace and backticks to preserve inline quotes.
const JUNK = '(?:[^\\w\\s<`]|<(?!<)){0,4}';
const DELIM_LINE = new RegExp(`^${JUNK}<{3,}\\s*(\\w+)\\s*>*$`);
const DELIM_PART = new RegExp(`^${JUNK}<{3,}\\s*(\\w*)$`);
/** Accept stray prefixes, at least three opening brackets, optional spaces after them and any number of closing brackets. Require an exact name to exclude Git conflict markers (<<<<<<< HEAD). */
function delimiterOf(trimmed: string): string | undefined {
  const name = DELIM_LINE.exec(trimmed)?.[1];
  return name ? DELIMS.find(d => d.slice(3, -3) === name) : undefined;
}

/** Does the last streaming line match a prefix of a delimiter under the same rules? */
function isDelimiterPrefix(tail: string): boolean {
  if (DELIMS.some(d => d.startsWith(tail))) return true;
  const part = DELIM_PART.exec(tail)?.[1];
  return part !== undefined && DELIMS.some(d => d.slice(3, -3).startsWith(part));
}

interface Mark { at: number; delimiter: string }

/** Find standalone delimiters outside code fences and track any fence still open at the end. Keep quoted markers inside code. Allow missing closing > with the same prefix rules used to hide streaming lines. */
function scan(lines: string[]): { marks: Mark[]; fenced: boolean } {
  const marks: Mark[] = [];
  let fence = '';
  lines.forEach((line, at) => {
    const trimmed = line.trim();
    const open = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (open) {
      if (!fence) fence = open;
      else if (open[0] === fence[0] && open.length >= fence.length && trimmed === open) fence = '';
      return;
    }
    if (fence || !trimmed.includes('<<<')) return;
    const delimiter = delimiterOf(trimmed);
    if (delimiter) marks.push({ at, delimiter });
  });
  return { marks, fenced: Boolean(fence) };
}

const PLAN_MARKS = ['<plan>', '</plan>'];

/** Strip standalone <plan> and </plan> lines outside code fences, keeping the content. Also strip partial final markers while streaming. */
function withoutPlanMarks(text: string, streaming: boolean): string {
  if (!streaming && !PLAN_MARKS.some(mark => text.includes(mark))) return text;
  const lines = text.split(/\r?\n/);
  let fence = '';
  let changed = false;
  const kept = lines.filter((line, at) => {
    const trimmed = line.trim();
    const open = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (open) {
      if (!fence) fence = open;
      else if (open[0] === fence[0] && open.length >= fence.length && trimmed === open) fence = '';
      return true;
    }
    if (fence) return true;
    if (PLAN_MARKS.includes(trimmed) || (streaming && at === lines.length - 1 && trimmed.length > 1 && PLAN_MARKS.some(mark => mark.startsWith(trimmed)))) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? kept.join('\n') : text;
}

/** Hide everything from the delimiter line onward, partial final delimiters while streaming, and <plan> and </plan> marker lines. */
export function visibleReply(text: string, streaming = false): string {
  // Delimiters and plan markers contain angle brackets even as streaming prefixes.
  if (!text.includes('<')) return text;
  const body = visibleBlocks(text, streaming);
  if (body.length < text.length && !body.includes('<')) return body;
  return withoutPlanMarks(body, streaming);
}

function visibleBlocks(text: string, streaming: boolean): string {
  if (!streaming && !text.includes('<<<')) return text;
  const lines = text.split(/\r?\n/);
  const { marks, fenced } = scan(lines);
  if (marks.length) return lines.slice(0, marks[0].at).join('\n').trimEnd();
  const tail = lines[lines.length - 1].trim();
  if (streaming && !fenced && tail && isDelimiterPrefix(tail)) return lines.slice(0, -1).join('\n').trimEnd();
  return text;
}

/** Skip leading blanks and take consecutive suggestion chips. A blank after a chip or a non-chip line ends the block. Keep the rest as body text. */
function chipBlock(lines: string[], from: number, to: number): { end: number; items: string[] } {
  const items: string[] = [];
  let end = from;
  let bulleted = false;
  let gap = false;
  let count = 0;
  for (let at = from; at < to; at++) {
    // Check the raw line for a blank terminator. Skip blanks between bulleted chips so spaced chips stay out of copied email bodies.
    const original = lines[at].trim();
    if (!original) { if (items.length) { if (!bulleted || count >= 3) break; gap = true; } continue; }
    if (gap && !/^(?:[-*•·▪◦]+\s*|\d+[.)]\s+)/.test(original)) break;
    gap = false;
    // Replace model-generated breaks (</br>, <br>, <br/>) with spaces before unquoting. Preserve other tags.
    const raw = original.replace(/<\/?br\s*\/?>/gi, ' ').trim();
    // Skip br-only lines without ending the block. Include them in the block after the first chip.
    if (!raw) { if (items.length) end = at + 1; continue; }
    if (!items.length) bulleted = /^(?:[-*•·▪◦]+\s*|\d+[.)]\s+)/.test(raw);
    const line = raw.replace(/^(?:[-*•·▪◦]+\s*|\d+[.)]\s+)/, '').replace(/^["'“‘「『]|["'”’」』]$/g, '').trim();
    // Limit chips to 60 characters and exclude backticks and Markdown headings.
    if (!line || line.length > 60 || line.includes('`') || /^#{1,6}\s/.test(line)) break;
    count++;
    if (!items.includes(line)) items.push(line);
    end = at + 1;
  }
  return { end, items: items.slice(0, 3) };
}

/**
 * Reports contain headings and bullets. Skip blanks and leave the first other line and everything after it in the body.
 * Keep up to two short lines before the first heading, such as result labels from other instructions. Without a heading, keep the entire block as body text.
 */
function reportBlock(lines: string[], from: number, to: number): { end: number; report?: AgentReport; keep: number[] } {
  const report: AgentReport = {};
  let current: keyof AgentReport | null | undefined;
  let end = from;
  const lead: number[] = [];
  for (let at = from; at < to; at++) {
    const raw = lines[at].trim();
    if (!raw) continue;
    const line = raw.replace(/^(?:[-*•·▪◦]\s+|\d+[.)]\s+)/, '');
    const found = REPORT_LABELS.find(([, pattern]) => pattern.test(line));
    if (!found && current === undefined && lead.length < 2 && raw.length <= 120) { lead.push(at); continue; }
    if (!found && (current === undefined || line === raw)) break;
    if (found) current = found[0];
    end = at + 1;
    // Strip bold and code markup because cards display plain text.
    const content = (found ? line.replace(found[1], '') : line).replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim();
    if (!current || !content) continue;
    const list = report[current] ??= [];
    if (list.length < 6) list.push(content.length > 200 ? `${content.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}…` : content);
  }
  return { end, report: Object.keys(report).length ? report : undefined, keep: end > from ? lead : [] };
}

/** Skip leading blanks and return raw prefixed memory candidates for backend scope and text parsing and filtering. Leave the body from the first unprefixed line, blank or other delimiter onward. Remove LAIR_MEMORY fragments with the block. */
function memoryBlock(lines: string[], from: number, to: number): { end: number; items: string[] } {
  const items: string[] = [];
  let end = from;
  for (let at = from; at < to; at++) {
    if (!lines[at].trim()) { if (end > from) break; continue; }
    if (hasCandidatePrefix(lines[at])) {
      end = at + 1;
      items.push(lines[at]);
    } else if (end > from && lines[at].includes('LAIR_MEMORY')) {
      end = at + 1;
    } else break;
  }
  return { end, items };
}

/**
 * Extract suggestions and reports from a finished reply using the last delimiter of each kind in either order.
 * Always remove standalone delimiters to prevent leaks and keep lines outside the block format in the body.
 */
export function splitReply(text: string): { body: string; suggestions: string[]; report?: AgentReport; memory: string[] } {
  const first = text.indexOf('<<<');
  if (first < 0) return { body: text, suggestions: [], memory: [] };
  // Check punctuation before the first candidate too. Parse the full text for earlier fences or CRs to preserve code quotes and newline conversion.
  const prefix = text.slice(0, text.lastIndexOf('\n', first) + 1);
  const start = prefix.includes('```') || prefix.includes('~~~') || prefix.includes('\r') ? 0 : prefix.length;
  const lines = text.slice(start).split(/\r?\n/);
  const { marks } = scan(lines);
  if (!marks.length) return { body: text, suggestions: [], memory: [] };
  const drop = new Set(marks.map(mark => mark.at));
  const take = <T extends { end: number }>(index: number, read: (from: number, to: number) => T): T => {
    const from = marks[index].at + 1;
    const block = read(from, marks[index + 1]?.at ?? lines.length);
    for (let at = from; at < block.end; at++) drop.add(at);
    return block;
  };
  // Remove all repeated blocks but read values only from the last one.
  const blocksOf = <T extends { end: number }>(delimiter: string, read: (from: number, to: number) => T): T[] =>
    marks.flatMap((mark, index) => mark.delimiter === delimiter ? [index] : []).map(index => take(index, read));
  const chips = blocksOf(NEXT_DELIM, (from, to) => chipBlock(lines, from, to));
  const suggestions = chips.length ? chips[chips.length - 1].items : [];
  const reports = blocksOf(REPORT_DELIM, (from, to) => reportBlock(lines, from, to));
  // Keep short lines before the heading in the body.
  for (const read of reports) for (const at of read.keep) drop.delete(at);
  const report = reports.length ? reports[reports.length - 1].report : undefined;
  const memoryBlocks = blocksOf(MEMORY_DELIM, (from, to) => memoryBlock(lines, from, to));
  const memory = memoryBlocks.length ? memoryBlocks[memoryBlocks.length - 1].items : [];
  const body = text.slice(0, start) + lines.filter((_, at) => !drop.has(at)).join('\n');
  return { body: body.trimEnd(), suggestions, report, memory };
}
