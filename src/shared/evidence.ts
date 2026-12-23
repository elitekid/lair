// Evidence citation syntax shared by the backend and UI.
// Single [S3-2] or grouped [S3-2, S1-5] citations use one-based source numbers per conversation and chunk numbers per extraction version.
// Skip fenced code blocks (``` or ~~~), inline code and Markdown link labels and URLs. Indentation alone does not exclude lines.

export interface CiteRef { s: number; c: number }
export interface CiteMatch extends CiteRef {
  /** Span including brackets. All citations in a group such as [S3-2, S1-5] share the group's start and end. */
  start: number;
  end: number;
}

const GROUP = /\[\s*S(\d{1,6})-(\d{1,6})(?:\s*,\s*S\d{1,6}-\d{1,6})*\s*\]/g;
const ONE = /S(\d{1,6})-(\d{1,6})/g;
export const CITE_PATTERN_SOURCE = GROUP.source;

/** Parse one identifier like "S3-2", returning undefined on mismatch. */
export function parseCiteKey(key: string): CiteRef | undefined {
  const found = /^S(\d{1,6})-(\d{1,6})$/.exec(key.trim());
  if (!found) return undefined;
  const s = Number(found[1]); const c = Number(found[2]);
  return s >= 1 && c >= 1 ? { s, c } : undefined;
}

export const citeKey = (ref: CiteRef): string => `S${ref.s}-${ref.c}`;

/** Return [start, end) ranges to skip for code blocks, inline code and links. */
export function excludedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  // Fenced blocks run from a leading ``` or ~~~ to a matching fence or the end of the text.
  const lines = text.split('\n');
  let offset = 0;
  let fence: { mark: string; start: number } | null = null;
  for (const line of lines) {
    const trimmed = line.replace(/^ {0,3}/, '');
    const open = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (open && open[1][0] === fence.mark[0] && open[1].length >= fence.mark.length && trimmed.slice(open[1].length).trim() === '') {
        ranges.push([fence.start, offset + line.length]);
        fence = null;
      }
    } else if (open) fence = { mark: open[1], start: offset };
    offset += line.length + 1;
  }
  if (fence) ranges.push([fence.start, text.length]);
  const inFence = (at: number) => ranges.some(([a, b]) => at >= a && at < b);
  // Inline code uses matching runs of backticks of equal length.
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '`' || inFence(i)) continue;
    let run = 1;
    while (text[i + run] === '`') run += 1;
    const close = findClose(text, i + run, run);
    if (close < 0) { i += run - 1; continue; }
    ranges.push([i, close + run]);
    i = close + run - 1;
  }
  // Skip labels and URLs in [text](url) and ![text](url). A bare [S3-2] has no following ( so it remains eligible.
  const link = /!?\[[^\]\n]*\]\([^)\n]*\)/g;
  for (let found = link.exec(text); found; found = link.exec(text)) {
    if (!inFence(found.index)) ranges.push([found.index, found.index + found[0].length]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

function findClose(text: string, from: number, run: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] !== '`') continue;
    let n = 1;
    while (text[i + n] === '`') n += 1;
    if (n === run) return i;
    i += n - 1;
  }
  return -1;
}

/** Find citations in order of appearance, including repeats. */
export function findCitations(text: string): CiteMatch[] {
  if (!text || text.indexOf('[') < 0) return [];
  const skip = excludedRanges(text);
  const hits: CiteMatch[] = [];
  GROUP.lastIndex = 0;
  for (let group = GROUP.exec(text); group; group = GROUP.exec(text)) {
    const start = group.index; const end = start + group[0].length;
    if (skip.some(([a, b]) => start < b && end > a)) continue;
    ONE.lastIndex = 0;
    for (let one = ONE.exec(group[0]); one; one = ONE.exec(group[0])) {
      const s = Number(one[1]); const c = Number(one[2]);
      if (s >= 1 && c >= 1) hits.push({ s, c, start, end });
    }
  }
  return hits;
}

/** Deduplicate citations in order of first appearance. */
export function uniqueCitations(text: string): CiteRef[] {
  const seen = new Set<string>();
  const list: CiteRef[] = [];
  for (const hit of findCitations(text)) {
    const key = citeKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ s: hit.s, c: hit.c });
  }
  return list;
}
