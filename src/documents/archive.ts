import { mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { unpackChunks, type ChunkBatch, type ChunkDraft, type ChunkRow } from './chunker';
import type { DocChunk, DocChunkInfo, DocStatus } from './types';
import { reader, interrupt, type ChunkTable, type PackedArchive, type PackedIndex } from './native';
import { VERSION_PATTERN } from './versions';
import { buildIndex, needsCodePointIndex, type SearchIndex } from './search';

// Each <root>/<extraction version>/ holds meta.json, chunks.json (headers), chunks.bin (text),
// index.json (BM25), and for DOCX, blocks.json and preview.html. Read concatenated text by chunk number and byte range.
// Sharing large results through this file avoids repeated copies between threads.

export type StoredStatus = Omit<DocStatus, 'id' | 'name' | 'progress' | 'reused' | 'startedAt' | 'finishedAt' | 'cancelled'>;
interface StoredMeta { v: 1; codePointIndex?: true; extractor: string; createdAt: number; bytes: number; status: StoredStatus }
export interface BlockRow { n: number; kind: 'p' | 'h' | 'li' | 'tr'; chars: number }

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

export interface ArchiveWrite {
  version: string;
  extractor: string;
  status: StoredStatus;
  packed?: PackedArchive;
  chunks: ChunkDraft[];
  index: Buffer;
  blocks?: BlockRow[];
  previewHtml?: string;
}

function packChunks(chunks: ChunkDraft[]) {
  const rows: ChunkRow[] = [];
  const buffers: Buffer[] = [];
  let offset = 0;
  chunks.forEach((chunk, i) => {
    const bytes = Buffer.from(chunk.text, 'utf8');
    rows.push({ n: i + 1, loc: chunk.loc, chars: chunk.text.length, ...(chunk.ocr ? { ocr: chunk.ocr } : {}), o: offset, b: bytes.length });
    buffers.push(bytes);
    offset += bytes.length;
  });
  const bin = Buffer.concat(buffers);
  return { bin, table: JSON.stringify(rows) };
}

/** Rename the temporary archive only after all writes finish so readers never see a partial archive. */
export async function writeArchive(root: string, tmpName: string, data: ArchiveWrite): Promise<number> {
  const tmp = join(root, tmpName);
  const dest = join(root, data.version);
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  const { bin, table } = data.packed ?? packChunks(data.chunks);
  const files: Array<[string, Buffer | string]> = [
    ['chunks.bin', bin],
    ['chunks.json', table],
    ['index.json', data.index],
  ];
  if (data.packed?.blockTable) files.push(['blocks.json', data.packed.blockTable]);
  if (data.packed?.preview) files.push(['preview.html', data.packed.preview]);
  if (data.blocks) files.push(['blocks.json', JSON.stringify(data.blocks)]);
  if (data.previewHtml !== undefined) files.push(['preview.html', data.previewHtml]);
  // Even on failure, wait for outstanding writes before removing the temporary directory.
  const writes = await Promise.allSettled(files.map(([name, body]) => writeFile(join(tmp, name), body)));
  for (const result of writes) {
    if (result.status === 'rejected') throw result.reason;
  }
  const bytes = files.reduce((sum, [, body]) => sum + Buffer.byteLength(body), 0);
  const meta: StoredMeta = { v: 1, codePointIndex: true, extractor: data.extractor, createdAt: Date.now(), bytes, status: data.status };
  // Write meta.json last to mark the archive as ready.
  const [, written, bodyInfo, indexInfo] = await Promise.all([
    writeFile(join(tmp, 'meta.json'), JSON.stringify(meta)),
    Buffer.isBuffer(table) ? stat(join(tmp, 'chunks.json')).catch(() => undefined) : undefined,
    data.packed ? stat(join(tmp, 'chunks.bin')).catch(() => undefined) : undefined,
    data.packed ? stat(join(tmp, 'index.json')).catch(() => undefined) : undefined,
  ]);
  let old = '';
  try {
    await stat(dest);
    old = join(root, `.old-${tmpName}`);
    await rename(dest, old);
  } catch (error) { if (!missing(error)) throw error; }
  await rename(tmp, dest);
  const indexPath = join(dest, 'index.json');
  indexes.delete(indexPath);
  recentIndexes.delete(indexPath);
  if (!isRootEnded(dest)) {
    const packed = { bytes: data.index };
    const index = indexInfo && {
      mtime: indexInfo.mtimeMs, ctime: indexInfo.ctimeMs, ino: indexInfo.ino, size: data.index.length,
      ref: new WeakRef(packed),
    };
    // Keep new attachments separate so they cannot evict indexes of previously searched documents.
    if (index && reader!.archiveRecent(index.size)) cacheIndex(recentIndexes, indexPath, { info: index, packed });
    const path = join(dest, 'chunks.json');
    if (written && Buffer.isBuffer(table) && (tables.size < TABLE_CACHE_LIMIT || tables.has(path))) {
      tables.set(path, {
        mtime: written.mtimeMs, size: written.size, rows: new WeakRef(table),
        index,
        body: bodyInfo && { mtime: bodyInfo.mtimeMs, ref: new WeakRef(bin) },
      });
    }
  }
  if (old) await rm(old, { recursive: true, force: true });
  return bytes;
}

/** null means there is no usable metadata. Throws when meta.json may exist but cannot be read now. */
async function loadMeta(dir: string): Promise<StoredMeta | null> {
  let text: string;
  try { text = await readFile(join(dir, 'meta.json'), 'utf8'); } catch (error) { if (missing(error)) return null; throw error; }
  try {
    const meta = JSON.parse(text) as StoredMeta;
    return meta?.v === 1 && meta.status ? meta : null;
  } catch { return null; }
}

export const readMeta = (dir: string): Promise<StoredMeta | null> => loadMeta(dir).catch(() => null);

/** Record the last access time for oldest-first eviction. */
export async function touch(dir: string): Promise<void> {
  const now = Date.now() / 1000;
  await utimes(dir, now, now).catch(() => undefined);
}

/** Reject late reads for closed temporary roots to prevent cache repopulation. New temporary chats use different roots. */
const endedRoots = new Set<string>();
export const markRootEnded = (root: string): void => { if (root) endedRoots.add(root); };
export const reopenRoot = (root: string): void => { endedRoots.delete(root); };
export const isRootEnded = (path: string): boolean => { for (const root of endedRoots) if (under(path, root)) return true; return false; };
const endedError = (): Error => new Error('이 임시 대화가 끝나서 읽지 않습니다');

const TABLE_CACHE_LIMIT = 8;
interface CachedTable {
  mtime: number;
  size: number;
  rows: ChunkTable | WeakRef<Buffer>;
  index?: { mtime: number; ctime: number; ino: number; size: number; ref: WeakRef<PackedIndex> };
  body?: { mtime: number; ref: WeakRef<Buffer> };
}
const tables = new Map<string, CachedTable>();
export async function chunkTable(dir: string): Promise<ChunkTable> {
  if (isRootEnded(dir)) throw endedError();
  const path = join(dir, 'chunks.json');
  const info = await stat(path);
  if (isRootEnded(dir)) throw endedError();
  const cached = tables.get(path);
  const hit = cached?.mtime === info.mtimeMs && cached.size === info.size ? cached.rows : undefined;
  if (hit && !(hit instanceof WeakRef)) return hit;
  const bytes = hit?.deref() ?? await readFile(path);
  const rows = new reader!.ChunkTable(bytes, interrupt);
  if (isRootEnded(dir)) throw endedError();
  // Attachments read the list first. Pass the text reference on to the next request for the same archive.
  if (hit && cached) cached.rows = rows;
  else if (tables.get(path) === cached) tables.set(path, { mtime: info.mtimeMs, size: info.size, rows });
  if (tables.size > TABLE_CACHE_LIMIT) tables.delete(tables.keys().next().value as string);
  return rows;
}

export async function readChunkHeads(dir: string): Promise<DocChunkInfo[]> {
  const table = await chunkTable(dir);
  return JSON.parse(table.heads());
}

export async function readChunks(dir: string, from?: number, to?: number): Promise<DocChunk[]> {
  return unpackChunks(await readChunkBatch(dir, from, to));
}

/** Read chunks with text over an inclusive, one-based range, defaulting to all chunks. */
export async function readChunkBatch(dir: string, from = 1, to = Number.MAX_SAFE_INTEGER): Promise<ChunkBatch | DocChunk[]> {
  const cached = tables.get(join(dir, 'chunks.json'));
  const path = join(dir, 'chunks.bin');
  const bin = cached?.body?.ref.deref();
  const [table, info] = await Promise.all([chunkTable(dir), bin && stat(path)]);
  if (isRootEnded(dir)) throw endedError();
  const buffer = bin && info && cached?.rows === table && info.mtimeMs === cached.body?.mtime && info.size === bin.length ? bin : undefined;
  const { heads, start, end, cuts } = table.select(from, to);
  if (!cuts.length) return [];
  const span = buffer ? buffer.subarray(start, end) : await readSpan(path, start, end);
  // Avoid copying unrelated bytes from partial views or pooled buffers into worker messages.
  const text = span.byteLength === span.buffer.byteLength ? span : span.toString('utf8');
  return { heads, text, cuts };
}

async function readSpan(path: string, start: number, end: number): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const span = Buffer.allocUnsafe(end - start);
    let offset = 0;
    while (offset < span.length) {
      const { bytesRead } = await file.read(span, offset, span.length - offset, start + offset);
      if (!bytesRead) throw new Error('incomplete chunk archive');
      offset += bytesRead;
    }
    return span;
  } finally { await file.close(); }
}

const victims = reader!.archiveVictims();
function cacheIndex<T>(cache: Map<string, T>, path: string, value: T): void {
  cache.set(path, value);
  const slot = victims[cache.size];
  if (slot >= 0) cache.delete([...cache.keys()][slot]);
}

type CachedPackedIndex = { info: NonNullable<CachedTable['index']>; packed: PackedIndex };
const recentIndexes = new Map<string, CachedPackedIndex>();
const indexes = new Map<string, { mtime: number; index: SearchIndex } | CachedPackedIndex>();
// Reuse the sample array across search targets and queries. Typed arrays over 64 bytes allocate off heap.
const sample = new Float64Array(13);
const sampleHead = sample.subarray(0, 8);
function fillSample(fresh: { mtime: number; ctime: number; size: number; ino: number }, info: { mtimeMs: number; ctimeMs: number; size: number; ino: number }): Float64Array {
  sample[0] = fresh.mtime; sample[1] = fresh.ctime; sample[2] = fresh.size; sample[3] = fresh.ino;
  sample[4] = info.mtimeMs; sample[5] = info.ctimeMs; sample[6] = info.size; sample[7] = info.ino;
  return sampleHead;
}
function fillAfter(after: { mtimeMs: number; ctimeMs: number; size: number; ino: number }, length: number): Float64Array {
  sample[8] = after.mtimeMs; sample[9] = after.ctimeMs; sample[10] = after.size; sample[11] = after.ino; sample[12] = length;
  return sample;
}
export function readIndex(dir: string): Promise<SearchIndex>;
export function readIndex(dir: string, packed: true): Promise<SearchIndex | PackedIndex>;
export async function readIndex(dir: string, packed = false): Promise<SearchIndex | PackedIndex> {
  if (isRootEnded(dir)) throw endedError();
  const path = join(dir, 'index.json');
  const info = await stat(path);
  if (isRootEnded(dir)) throw endedError();
  const cached = indexes.get(path);
  if (packed) {
    const saved = recentIndexes.get(path) ?? (cached && 'packed' in cached ? cached : undefined);
    const fresh = saved?.info ?? tables.get(join(dir, 'chunks.json'))?.index;
    if (fresh && reader!.archiveIndex(fillSample(fresh, info)) === 1) {
      const live = saved?.packed ?? fresh.ref.deref();
      if (live) return live;
      // If GC reclaimed the index during chunk transfer, parse only query terms for a recently written file.
      const read = await readFile(path);
      const after = await stat(path);
      if (isRootEnded(dir)) throw endedError();
      fillSample(fresh, info);
      const action = reader!.archiveIndex(fillAfter(after, read.length));
      if (action === 2) {
        const loaded = { bytes: read };
        fresh.ref = new WeakRef(loaded);
        cacheIndex(indexes, path, { info: fresh, packed: loaded });
        return loaded;
      }
    }
  }
  if (cached && 'index' in cached && cached.mtime === info.mtimeMs) return cached.index;
  let json = (await readFile(path)).toString('utf8');
  // Older indexes stored only whole terms of three or more characters starting with supplementary-plane CJK.
  // Rebuild from archived chunks without the source, using only the existing cache to preserve files and size records.
  if (needsCodePointIndex(json) && !(await readMeta(dir))?.codePointIndex) {
    json = buildIndex((await readChunks(dir)).map(chunk => chunk.text)).toString('utf8');
  }
  const index = JSON.parse(json) as SearchIndex;
  // Reuse the loaded index's length table across searches.
  index.lens = Uint32Array.from(index.lens);
  if (isRootEnded(dir)) throw endedError();
  cacheIndex(indexes, path, { mtime: info.mtimeMs, index });
  return index;
}

const under = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Clear cached tables and indexes under this root when deleting temporary chat data. Return the count cleared. */
export function dropArchiveCaches(root: string): number {
  let count = 0;
  for (const cache of [tables, indexes, recentIndexes] as Array<Map<string, unknown>>) {
    for (const path of [...cache.keys()]) if (under(path, root)) { cache.delete(path); count += 1; }
  }
  return count;
}

export const archiveCacheSizes = (): { tables: number; indexes: number } => ({ tables: tables.size, indexes: indexes.size + recentIndexes.size });
export { under as isUnder };

export async function blockCount(dir: string): Promise<number> {
  const bytes = await readFile(join(dir, 'blocks.json'));
  const count = reader!.docxPreview(bytes, interrupt);
  return count >= 0 ? count : (JSON.parse(bytes.toString('utf8')) as BlockRow[]).length;
}

export const readPreviewHtml = async (dir: string): Promise<string> => (await readFile(join(dir, 'preview.html'))).toString('utf8');

export async function removeArchive(root: string, version: string): Promise<void> {
  if (!VERSION_PATTERN.test(version)) return;
  await rm(join(root, version), { recursive: true, force: true });
}

/** When over quota, evict unpinned persistent archives oldest first. Clean up incomplete temporary directories too. Return the number of versions planned for removal; one pinned after planning stays. */
export async function evict(root: string, limitBytes: number, pinned: Pick<ReadonlySet<string>, 'has'>, keep: string): Promise<number> {
  let names: string[];
  try { names = await readdir(root); } catch (error) { if (missing(error)) return 0; throw error; }
  if (reader!.archiveSkip(names.length, names[0] ?? '', keep)) return 0;
  const now = Date.now();
  const dirs: string[] = [];
  const rows = new Float64Array(names.length * 5);
  for (const name of names) {
    const dir = join(root, name);
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) continue;
    const version = VERSION_PATTERN.test(name);
    const meta = version ? await loadMeta(dir).catch(() => undefined) : null;
    // A folder whose metadata cannot be read now is not an incomplete one. Leave it for a later run.
    if (meta === undefined) continue;
    rows.set([info.mtimeMs, Number(version), Number(!!meta), meta?.bytes ?? 0, Number(pinned.has(name))], dirs.length * 5);
    dirs.push(name);
  }
  const plan = reader!.archiveEvict(dirs, rows.subarray(0, dirs.length * 5), keep, now, limitBytes);
  const removed = plan.pop()!;
  // Ask again right before each removal: the pin state above was read before the plan.
  for (const slot of plan) if (!pinned.has(dirs[slot])) await rm(join(root, dirs[slot]), { recursive: true, force: true });
  return removed;
}
