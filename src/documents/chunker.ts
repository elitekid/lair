import type { DocChunk, DocChunkInfo, DocLoc, DocOcrInfo } from './types';

export interface ChunkRow extends DocChunkInfo { o: number; b: number }

// For text spanning the entire buffer, decode once on receipt and split at UTF-16 offsets.
export interface ChunkBatch { heads: string; text: string | Uint8Array; cuts: Uint32Array }

export function unpackChunks(batch: ChunkBatch | DocChunk[]): DocChunk[] {
  if (Array.isArray(batch)) return batch;
  const { text: view, cuts } = batch;
  const heads = JSON.parse(batch.heads) as DocChunkInfo[];
  const text = typeof view === 'string' ? view : Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('utf8');
  return heads.map((head, i) => Object.assign(head, { text: text.slice(i ? cuts[i - 1] : 0, cuts[i]) }));
}

/** A draft chunk contains text from a single location. */
export interface ChunkDraft { loc: DocLoc; text: string; ocr?: DocOcrInfo }
