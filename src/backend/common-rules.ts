// Use one marked block of common rules per file, as in the legacy app. Store the body hash in the start marker.
// Preserve the BOM, line endings and everything outside the block.
import { createHash } from 'node:crypto';
import { COMMON_MEMORY_LIMITS, memoryChars } from '../shared/common-memory';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

export const RULES_END = '<!-- lair:rules:end -->';
const RULES_START = /^<!--\s*lair:rules:start\s+v1\s+hash=([a-f\d]{12})\b.*-->\s*$/;
const LINE = /\r\n|\n|\r/;
/** Common rules text limit, matching the default limit for combined AGENTS.md files in Codex. */
export const COMMON_RULES_LIMIT = 32 * 1024;

/** Whether rules exceed the limits of the memory list they are stored in: one item, or all items of one project or of no project. */
export function rulesOverLimit(blocks: ReadonlyArray<{ text: string; projectId?: string }>): boolean {
  const totals = new Map<string | undefined, number>();
  return blocks.some(({ text, projectId }) => {
    const size = memoryChars(text);
    const total = (totals.get(projectId) ?? 0) + size;
    totals.set(projectId, total);
    return size > COMMON_MEMORY_LIMITS.item || total > COMMON_MEMORY_LIMITS.scope;
  });
}

/** First 12 SHA-256 hex digits of the body after normalizing to LF and removing the trailing newline. */
export function blockHash(body: string): string {
  return createHash('sha256').update(normalizeBody(body), 'utf8').digest('hex').slice(0, 12);
}

export function normalizeBody(body: string): string {
  return body.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

function startMarker(hash: string): string {
  return `<!-- lair:rules:start v1 hash=${hash} — managed by Lair shared rules; edits here are reported as a conflict on the next apply -->`;
}

export interface RulesBlock { startLine: number; endLine: number; markerHash: string; body: string; startText: string; endText: string }

function splitBom(text: string): { bom: string; rest: string } {
  return text.startsWith('﻿') ? { bom: '﻿', rest: text.slice(1) } : { bom: '', rest: text };
}

function newlineOf(text: string): string {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(^|[^\r])\n/g) ?? []).length;
  return crlf > lf ? '\r\n' : '\n';
}

/** Find the block. Omit block if absent and return an error for multiple blocks or a missing end marker. */
export function findBlock(text: string): { block?: RulesBlock; error?: string; errorI18n?: WireText } {
  if (!text.includes('lair:rules:start')) return {};
  return scanBlock(splitBom(text).rest.split(LINE));
}

function scanBlock(lines: string[]): ReturnType<typeof findBlock> {
  let found: RulesBlock | undefined;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(RULES_START);
    if (!match) continue;
    if (found) return { error: /* i18n-keep: Fallback for older clients without errorI18n support */ '공통 규칙 구역이 둘 이상이야.', errorI18n: wire('wireWork.rules.blockMultiple') };
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (RULES_START.test(lines[j])) return { error: /* i18n-keep: Fallback for older clients without errorI18n support */ '공통 규칙 구역이 끝나기 전에 다른 구역이 시작돼.', errorI18n: wire('wireWork.rules.blockNested') };
      if (lines[j].trim() === RULES_END) { end = j; break; }
    }
    if (end === -1) return { error: /* i18n-keep: Fallback for older clients without errorI18n support */ '공통 규칙 구역의 끝 표식이 없어.', errorI18n: wire('wireWork.rules.blockNoEnd') };
    found = { startLine: i, endLine: end, markerHash: match[1], body: lines.slice(i + 1, end).join('\n').replace(/\n+$/, ''),
      startText: lines[i], endText: lines[end] };
    i = end;
  }
  return found ? { block: found } : {};
}

/** Line number after YAML front matter, or 0 if absent. */
function insertLine(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return 0;
  for (let i = 1; i < lines.length; i++) if (lines[i].trim() === '---') return i + 1;
  return 0;
}

/** Insert or replace the block, returning the original text if the block already matches. */
export function applyBlock(text: string, body: string): string {
  const { bom, rest } = splitBom(text);
  const clean = normalizeBody(body);
  const hash = blockHash(clean);
  const lines = rest.split(LINE);
  const { block, error, errorI18n } = rest.includes('lair:rules:start') ? scanBlock(lines) : {};
  if (error) throw errorI18n ? new WireError(errorI18n, error) : new Error(error);
  if (block && block.markerHash === hash && blockHash(block.body) === hash) return text;
  const nl = rest.includes('\r') ? newlineOf(rest) : '\n';
  const rendered = [startMarker(hash), ...(clean ? clean.split('\n') : []), RULES_END];
  if (block) {
    return bom + [...lines.slice(0, block.startLine), ...rendered, ...lines.slice(block.endLine + 1)].join(nl);
  }
  if (!rest) return bom + rendered.join(nl) + nl;
  const at = insertLine(lines);
  // Separate the block from the original text with one blank line. Remove it with the block.
  return bom + [...lines.slice(0, at), ...rendered, '', ...lines.slice(at)].join(nl);
}

/** Remove the block and one following blank line. Return the original text if absent. */
export function removeBlock(text: string): string {
  if (!text.includes('lair:rules:start')) return text;
  const { bom, rest } = splitBom(text);
  const lines = rest.split(LINE);
  const found = scanBlock(lines);
  if (found.error) throw found.errorI18n ? new WireError(found.errorI18n, found.error) : new Error(found.error);
  if (!found.block) return text;
  const nl = newlineOf(rest);
  let after = found.block.endLine + 1;
  if (after < lines.length - 1 && lines[after] === '') after++;
  return bom + [...lines.slice(0, found.block.startLine), ...lines.slice(after)].join(nl);
}

/** Compare marker lines and body to see whether the preceding file edit changed the block. */
export function blockEdited(before: string, after: string): boolean {
  const a = findBlock(before);
  const b = findBlock(after);
  // The app cannot write malformed blocks (duplicates or missing end marker). Allow manual repairs in the editor.
  if (a.error) return false;
  if (!a.block) return Boolean(b.block || b.error);
  if (b.error || !b.block) return true;
  return a.block.startText.trim() !== b.block.startText.trim() || normalizeBody(a.block.body) !== normalizeBody(b.block.body);
}
