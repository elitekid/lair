// Import a Markdown or text file as one archived conversation.
// Store one message with role document without inferring roles or conversation boundaries.
import type { Readable } from 'node:stream';
import type { ArchiveDraft } from './archive-db';

/** Files over 32 MiB count as unreadable. */
export const MARKDOWN_MAX_BYTES = 32 * 1024 * 1024;
const TITLE_MAX = 300;

export interface MarkdownInput {
  /** Display name (file name for standalone files, entry path for ZIP entries). */
  name: string;
  externalId: string;
  mtimeMs: number;
  size: number;
  open(): Readable;
}

export type MarkdownResult = { draft: ArchiveDraft; replacedChars: number } | { unreadable: true };

function titleOf(text: string, name: string): string {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') continue;
    if (line.startsWith('# ')) {
      const title = line.slice(2).trim();
      if (title) return title.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '');
    }
    break;
  }
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

/** Return {unreadable} on size or read errors. Propagate ZipError for ZIP entries. */
export async function readMarkdownFile(input: MarkdownInput): Promise<MarkdownResult> {
  if (input.size > MARKDOWN_MAX_BYTES) return { unreadable: true };
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stream = input.open();
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      bytes += buf.length;
      if (bytes > MARKDOWN_MAX_BYTES) { stream.destroy(); return { unreadable: true }; }
      chunks.push(buf);
    }
  } catch (error) {
    if ((error as { name?: string }).name === 'ZipError') throw error;
    return { unreadable: true };
  }
  let raw = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) raw = raw.subarray(3);
  const decoded = raw.toString('utf8');
  let replacedChars = 0;
  for (let at = decoded.indexOf('�'); at >= 0; at = decoded.indexOf('�', at + 1)) replacedChars++;
  const text = decoded.normalize('NFC');
  const when = Math.round(input.mtimeMs);
  return {
    draft: {
      externalId: input.externalId,
      title: titleOf(text, input.name),
      createdAt: when,
      updatedAt: when,
      messages: [{ seq: 0, role: 'document', createdAt: when, text }],
    },
    replacedChars,
  };
}
