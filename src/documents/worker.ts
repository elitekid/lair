import { readFile, stat } from 'node:fs/promises';
import { parentPort, receiveMessageOnPort } from 'node:worker_threads';
import { join } from 'node:path';
import { chunkTable, archiveCacheSizes, dropArchiveCaches, markRootEnded, readChunkBatch, readChunkHeads, readChunks, readIndex, reopenRoot } from './archive';
import { cancelRead, runExtract, type ExtractRequest } from './extract';
import { shrinkJpeg } from './image-shrink';
import { cancelOcr, shutdownOcr } from './ocr';
import { docxPreview, dropParsed, parsedCacheSize, sheetWindow, textAround, type SheetWindowRequest, type TextAroundRequest } from './preview';
import { reader, interrupt } from './native';
import { DOC_LIMITS, type DocHit, type DocRef, type DocSearchResult } from './types';
import type { WireText } from '../shared/i18n/wire';

// The backend starts this document worker with worker_threads. It accepts { id, op, args } and returns { id, ok, value|error }.
// The backend serializes extraction requests. Archive reads, searches, and preview calculations can run during extraction
// because extraction leaves this worker available while waiting for OCR. Large results go to archive files; messages carry references.

const port = parentPort;
if (!port) throw new Error('문서 작업자는 worker_threads 안에서만 돌아');

/** Resolve a client reference to an absolute archive path. */
interface Target { ref: DocRef; dir: string }
interface SearchArgs { targets: Target[]; query: string; budgetChars: number; minScore?: number; maxHits?: number }

async function search(args: SearchArgs): Promise<DocSearchResult> {
  const search = new reader!.DocumentSearch(args.query, args.minScore ?? 0);
  const missingRefs: DocRef[] = [];
  const targets = args.targets;
  for (const [position, target] of targets.entries()) {
    try {
      const [index, rows] = await Promise.all([readIndex(target.dir, true), chunkTable(target.dir)]);
      search.add(position, index, rows, interrupt);
    } catch { missingRefs.push(target.ref); }
  }
  const runs = reader!.archiveFinish(search, args.budgetChars, args.maxHits ?? Number.MAX_SAFE_INTEGER, interrupt);
  const [matched, skipped, usedChars] = runs;
  const hits: DocHit[] = [];
  for (let offset = 3; offset < runs.length;) {
    const target = targets[runs[offset++]];
    const first = runs[offset++];
    const last = runs[offset++];
    const chunks = await readChunks(target.dir, first, last);
    for (const chunk of chunks) {
      hits.push({
        ref: target.ref, n: chunk.n, loc: chunk.loc, chars: chunk.chars,
        score: runs[offset + chunk.n - first], text: chunk.text,
        ...(chunk.ocr ? { ocr: chunk.ocr } : {}),
      });
    }
    offset += last - first + 1;
  }
  return { hits, matched, skipped, usedChars, missingRefs };
}

/** Return reduced JPEG bytes, or null when no reduction is needed or the file cannot be read. */
async function shrinkFile(path: unknown): Promise<Uint8Array | null> {
  try {
    if (typeof path !== 'string') return null;
    const info = await stat(path);
    if (!info.isFile() || info.size > DOC_LIMITS.fileBytes) return null;
    const shrunk = shrinkJpeg(await readFile(path), 'attachment');
    return shrunk ? new Uint8Array(shrunk.buffer, shrunk.byteOffset, shrunk.byteLength) : null;
  } catch {
    return null;
  }
}

// The extraction in progress. Only one runs at a time.
let extracting: ExtractRequest | undefined;

async function handle(op: string, args: any, id: number): Promise<unknown> {
  if (op === 'extract') {
    extracting = args as ExtractRequest;
    return runExtract(extracting, status => port!.postMessage({ type: 'progress', id, status }), catchUp).finally(() => { extracting = undefined; });
  }
  if (op === 'pin') { extracting?.pinned.push(args.version); return true; }
  if (op === 'heads') return readChunkHeads(args.dir);
  if (op === 'shrink') return shrinkFile(args.path);
  if (op === 'chunks') return readChunkBatch(args.dir, args.from, args.to);
  if (op === 'search') return search(args as SearchArgs);
  if (op === 'docx') return docxPreview(args.dir);
  if (op === 'sheet') return sheetWindow(args as SheetWindowRequest);
  if (op === 'text') return textAround(args as TextAroundRequest);
  // final marks a temporary archive as closed so pending async reads cannot refill its cache; reopen clears the mark.
  if (op === 'drop') { if (args.final) markRootEnded(args.root); return dropArchiveCaches(args.root) + dropParsed(args.root); }
  if (op === 'reopen') { reopenRoot(args.root); return true; }
  if (op === 'cacheInfo') return { ...archiveCacheSizes(), parsed: parsedCacheSize() };
  if (op === 'ping') return { resources: join(__dirname) };
  throw new Error(`알 수 없는 작업이야: ${op}`);
}

function receive(message: { id: number; op: string; args: unknown }): void {
  if (message.op === 'cancelRead') { cancelRead(message.args); return; }
  if (message.op === 'cancelOcr') { cancelOcr(); return; }
  if (message.op === 'close') { void shutdownOcr().finally(() => process.exit(0)); return; }
  handle(message.op, message.args, message.id).then(
    value => {
      port!.postMessage({ id: message.id, ok: true, value });
    },
    error => port!.postMessage({ id: message.id, ok: false, error: (error as Error)?.message ?? String(error), errorI18n: (error as { i18n?: WireText })?.i18n }),
  );
}
port.on('message', receive);

/** Handle the messages already waiting, without returning to the event loop. */
function catchUp(): void {
  for (let waiting = receiveMessageOnPort(port!); waiting; waiting = receiveMessageOnPort(port!)) receive(waiting.message);
}
