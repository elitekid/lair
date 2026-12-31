import { interrupt, reader, readTable, readWord, extractNative, extractionCancelled } from './native';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { evict, readMeta, touch, writeArchive, type StoredStatus } from './archive';
import { utf8Table, type Utf8Table } from './charset';
import { JobTimeout, Unreadable, addMissing, addNote, docText, groupedNumber, setPartialReason, tickOcr, type Draft, type ExtractContext } from './context';
import type { WireText } from '../shared/i18n/wire';
import { wordDraft } from './docx';
import { IMAGE_LONG_SIDE, shrinkJpeg } from './image-shrink';
import { OcrEngineError, OcrTimeout, ocrImage } from './ocr';
import { rememberText } from './preview';
import { extractPdf } from './pdf';
import { buildIndex } from './search';
import { csvName, unreadableTable } from './sheets';
import { DOC_INTERRUPT, DOC_LIMITS, type DocKind, type DocLimits, type DocStatus } from './types';
import { extractorVersionFor, extractVersionOf, sha256 } from './versions';
import { kindOf } from './kinds';

// Read once for both source hashing and extraction. Reuse a matching archived extraction unless force is set.

export interface ExtractRequest {
  id: string;
  path: string;
  name: string;
  force: boolean;
  /** Persistent cacheDir or a caller-provided temporary archive directory */
  root: string;
  temp: boolean;
  /** The caller names the temporary directory under root so it can remove it on cancellation. */
  tmpName: string;
  pinned: string[];
  cacheLimit: number;
  limits?: Partial<DocLimits>;
}

export type Report = (status: DocStatus) => void;

const blank = (request: ExtractRequest, kind: DocKind): DocStatus => ({ id: request.id, name: request.name, kind, state: 'reading', missing: [], notes: [], startedAt: Date.now() });

function textNotes(draft: Draft, encoding: string, keep: number, lines: number, ctx: ExtractContext): Draft {
  if (encoding === 'cp949') addNote(draft, 'UTF-8 이 아니라서 CP949 로 읽었어', docText('wireDocs.note.cp949'));
  if (encoding.startsWith('utf-16')) addNote(draft, 'UTF-16 글이라 줄 위치로 원문을 열 때 어긋날 수 있어', docText('wireDocs.note.utf16'));
  if (keep < lines) {
    addMissing(draft, `${keep + 1}~${lines}줄은 글자 수 한도(${ctx.limits.chars.toLocaleString('ko-KR')}자)를 넘어 읽지 않았어`,
      docText('wireDocs.missing.textCharLimit', { range: `${keep + 1}-${lines}`, limit: groupedNumber(ctx.limits.chars) }));
    setPartialReason(draft, '한도를 넘은 부분이 있어', docText('wireDocs.reason.overLimit'));
  }
  return draft;
}

function textDraft(bytes: Buffer, ctx: ExtractContext): Draft {
  const packed = extractNative(() => reader.readText(bytes, ctx.limits.chunkChars, ctx.limits.chars, interrupt));
  return textNotes({ packed, chunks: [], locKind: 'lines', notes: [], missing: [], lines: packed.lines },
    packed.encoding, packed.kept, packed.lines, ctx);
}

async function imageDraft(bytes: Buffer, ctx: ExtractContext): Promise<Draft> {
  const draft: Draft = { chunks: [], locKind: 'image', notes: [], missing: [] };
  ctx.progress(0, 1, '그림', docText('wireDocs.unit.image'));
  try {
    const result = await ocrImage(shrinkJpeg(bytes) ?? bytes, ctx.limits.ocrPageMs, ctx.limits);
    ctx.progress(1, 1, '그림', docText('wireDocs.unit.image'));
    if (result.packed) draft.packed = result.packed;
    if (result.empty) {
      addMissing(draft, '그림 전체: 글을 찾지 못했어', docText('wireDocs.missing.imageNoText'));
      setPartialReason(draft, '그림에서 글을 찾지 못했어', docText('wireDocs.reason.imageNoText'));
      return draft;
    }
    const { blurry } = result;
    tickOcr(draft, result.confidence, blurry);
    if (blurry) addNote(draft, `글자가 흐리게 읽혔어(신뢰도 ${result.confidence})`, docText('wireDocs.note.imageBlurry', { confidence: result.confidence }));
  } catch (error) {
    // Timeouts and engine errors are independent of the file, so leave them uncached.
    if (error === extractionCancelled || error instanceof OcrTimeout || error instanceof OcrEngineError) throw error;
    const detail = (error as Error).message.split('\n')[0];
    throw new Unreadable(`그림을 읽지 못했어: ${detail}`, docText('wireDocs.error.imageReadFailed', { detail }));
  }
  return draft;
}

/** Keep only chunks that fit the character limit and record the omitted range. */
function capChars(draft: Draft, max: number): void {
  let used = 0;
  let keep = draft.chunks.length;
  for (let i = 0; i < draft.chunks.length; i += 1) {
    used += draft.chunks[i].text.length;
    if (used > max) { keep = i; break; }
  }
  if (keep >= draft.chunks.length && !draft.packed?.dropped) return;
  const dropped = draft.chunks.slice(keep);
  draft.chunks = draft.chunks.slice(0, keep);
  const range = draft.packed?.dropped;
  const first = range ? { kind: draft.locKind, page: range[0], from: range[0] } : dropped[0].loc;
  const last = range ? { kind: draft.locKind, page: range[1], to: range[1] } : dropped[dropped.length - 1].loc;
  let where = '뒷부분';
  const limit = groupedNumber(max);
  let i18n = docText('wireDocs.missing.extractedLimitRest', { limit });
  if (first.kind === 'page' && last.kind === 'page') {
    where = first.page === last.page ? `${first.page}쪽` : `${first.page}~${last.page}쪽`;
    i18n = docText('wireDocs.missing.extractedLimitPages', { pages: first.page === last.page ? `${first.page}` : `${first.page}-${last.page}`, limit });
  } else if (first.kind === 'block' && last.kind === 'block') {
    where = `블록 ${first.from}~${last.to}`;
    i18n = docText('wireDocs.missing.extractedLimitBlocks', { range: `${first.from}-${last.to}`, limit });
  }
  addMissing(draft, `${where}은 뽑은 글 글자 수 한도(${max.toLocaleString('ko-KR')}자)를 넘어 읽지 않았어`, i18n);
  setPartialReason(draft, '한도를 넘은 부분이 있어', docText('wireDocs.reason.overLimit'));
}

async function run(kind: DocKind, bytes: Buffer, request: ExtractRequest, ctx: ExtractContext): Promise<Draft> {
  if (kind === 'pdf') return extractPdf(bytes, ctx);
  if (kind === 'docx') {
    const packed = extractNative(() => readWord(bytes, ctx.limits));
    ctx.check();
    return wordDraft(bytes, packed, ctx);
  }
  if (kind === 'xlsx' || kind === 'csv') {
    const { zipBytes } = ctx.limits;
    const name = csvName(request.name);
    let table;
    const source = kind === 'csv' ? utf8Table(bytes) : { bytes };
    try {
      table = extractNative(() => readTable(source.bytes, kind === 'xlsx', name, kind === 'csv' && /\.tsv$/i.test(request.name),
        ctx.limits, detail => unreadableTable(bytes, zipBytes, detail), undefined, ctx.deadline));
    } catch (error) { if (error !== extractionCancelled) ctx.check(); throw error; }
    ctx.check();
    if (!table) unreadableTable(bytes, zipBytes);
    const book = table;
    const draft: Draft = {
      packed: book.archive, chunks: [], locKind: 'cells', missing: [], sheets: book.sizes,
      notes: [],
    };
    const { charset } = source as Utf8Table;
    if (charset === 'CP949') addNote(draft, 'UTF-8 이 아니라서 CP949 로 읽었어', docText('wireDocs.note.cp949'));
    else if (charset) addNote(draft, `UTF-8 이 아니라서 ${charset} 인코딩으로 읽었어`, docText('wireDocs.note.encoding', { encoding: charset }));
    if (book.stopped) {
      const { row, byCells } = book;
      const sheet = book.sizes[book.stopped - 1].name;
      addMissing(draft, `시트 ${sheet} 의 ${row}행부터는 ${byCells ? '셀 수' : '글자 수'} 한도를 넘어 읽지 않았어`,
        docText(byCells ? 'wireDocs.missing.sheetCellLimit' : 'wireDocs.missing.sheetCharLimit', { sheet, row }));
      for (const rest of book.sizes.slice(book.stopped)) {
        addMissing(draft, `시트 ${rest.name} 은 한도를 넘어 읽지 않았어`, docText('wireDocs.missing.sheetSkipped', { sheet: rest.name }));
      }
      setPartialReason(draft, '한도를 넘은 부분이 있어', docText('wireDocs.reason.overLimit'));
    }
    if (charset && (source as Utf8Table).unsure) {
      setPartialReason(draft, `${charset} 인코딩으로 읽었지만 글자가 깨졌을 수 있어. UTF-8 로 저장해 다시 첨부해 줘`,
        docText('wireDocs.reason.encodingUnsure', { encoding: charset }));
    }
    return draft;
  }
  if (kind === 'image') return imageDraft(bytes, ctx);
  return textDraft(bytes, ctx);
}

// Run one read per worker at a time. Keep late cancellations from affecting the next file.
let reading: { id: string; controller: AbortController } | undefined;
export function cancelRead(id: unknown): void {
  if (reading && reading.id === id) reading.controller.abort();
}

/** catchUp applies the pins that are still waiting in the message queue to request.pinned. */
export async function runExtract(request: ExtractRequest, report: Report, catchUp: () => void): Promise<DocStatus> {
  const limits = { ...DOC_LIMITS, ...request.limits };
  let kind = kindOf(request.name);
  const status = blank(request, kind);
  const finish = (patch: Partial<DocStatus>): DocStatus => ({ ...status, ...patch, progress: undefined, finishedAt: Date.now() });
  if (kind === 'unsupported') return finish({ state: 'unsupported', reason: '이 형식은 아직 읽지 않아', reasonI18n: docText('wireDocs.reason.unsupported') });
  async function load(signal: AbortSignal): Promise<Buffer | DocStatus> {
    try {
      const info = await stat(request.path);
      signal.throwIfAborted();
      if (!info.isFile()) return finish({ state: 'failed', reason: '파일이 아니야', reasonI18n: docText('wireDocs.reason.notFile') });
      if (info.size > limits.fileBytes) {
        const mib = Math.round(limits.fileBytes / 1024 / 1024);
        return finish({ state: 'failed', reason: `파일이 ${mib} MiB 를 넘어서 읽지 않았어`, reasonI18n: docText('wireDocs.reason.tooLarge', { mib }), size: info.size });
      }
      status.size = info.size;
      return await readFile(request.path, { signal });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return finish({ state: 'failed', reason: '파일이 없어', reasonI18n: docText('wireDocs.reason.notFound') });
      const detail = (error as Error).message;
      return finish({ state: 'failed', reason: `파일을 읽지 못했어: ${detail}`, reasonI18n: docText('wireDocs.reason.readFailed', { detail }) });
    }
  }
  const { idle, reading: loading, stopRead } = DOC_INTERRUPT;
  const controller = new AbortController();
  reading = { id: request.id, controller };
  const active = Atomics.compareExchange(interrupt, 0, idle, loading) === idle;
  let input: Buffer | DocStatus;
  let stopped = false;
  try {
    input = await load(controller.signal);
  } finally {
    reading = undefined;
    stopped = active && Atomics.exchange(interrupt, 0, idle) === stopRead;
  }
  if (stopped) return finish({ state: 'failed', cancelled: true, reason: '취소했어', reasonI18n: docText('wireDocs.reason.cancelled') });
  if (!Buffer.isBuffer(input)) return input;
  const bytes = input;
  if (kind === 'unknown') {
    if (reader.looksBinary(bytes)) return finish({ state: 'unsupported', reason: '이 형식은 아직 읽지 않아', reasonI18n: docText('wireDocs.reason.unsupported') });
    kind = 'text';
  }
  status.kind = kind;
  const sourceVersion = sha256(bytes);
  // CSV results depend on delimiter detection (.tsv) and sheet name (filename). Reprocess images when downscaling rules change.
  // Office and CSV results cached before the damage and encoding checks are read again.
  let variant = '';
  if (kind === 'csv') variant = `${/\.tsv$/i.test(request.name) ? 'tsv' : 'csv'}|${csvName(request.name)}|charset1`;
  else if (kind === 'docx' || kind === 'xlsx') variant = 'checked1';
  else if (kind === 'image') variant = `long${IMAGE_LONG_SIDE}`;
  const version = extractVersionOf(sourceVersion, kind, variant);
  const ref = { version, ...(request.temp ? { root: request.root } : {}) };
  const dir = join(request.root, version);
  const base = { sourceVersion, version, ref };
  if (!request.force) {
    const meta = await readMeta(dir);
    if (meta) {
      await touch(dir);
      return finish({ ...meta.status, ...base, kind: meta.status.kind, reused: true });
    }
  }
  report({ ...status, ...base, state: 'reading' });
  const deadline = Date.now() + limits.jobMs;
  const ctx: ExtractContext = {
    name: request.name,
    limits,
    deadline,
    progress: (done, total, unit, unitI18n) => report({ ...status, ...base, state: 'reading', progress: { done, total, unit, ...(unitI18n ? { unitI18n } : {}) } }),
    check: () => { if (Date.now() > deadline) throw new JobTimeout(); },
  };
  let draft: Draft;
  try {
    draft = await run(kind, bytes, request, ctx);
  } catch (error) {
    if (error === extractionCancelled) {
      return finish({ ...base, state: 'failed', cancelled: true, reason: '취소했어', reasonI18n: docText('wireDocs.reason.cancelled') });
    }
    // Cache file errors (Unreadable). Timeouts and unexpected errors may resolve on retry.
    if (error instanceof Unreadable) return saveFailure(request, base, finish, kind, error.message, error.i18n);
    if (error instanceof JobTimeout) return finish({ ...base, state: 'failed', reason: error.message, reasonI18n: error.i18n });
    const detail = (error as Error).message.split('\n')[0];
    // For app-generated OCR timeouts, use a composite key including the inner error and pass its arguments without parsing the message.
    if (error instanceof OcrTimeout && error.i18n) return finish({ ...base, state: 'failed', reason: `읽는 중 오류가 났어: ${detail}`, reasonI18n: docText('wireDocs.reason.extractErrorOcrTimeout', error.i18n.args) });
    return finish({ ...base, state: 'failed', reason: `읽는 중 오류가 났어: ${detail}`, reasonI18n: docText('wireDocs.reason.extractError', { detail }) });
  }
  if (kind === 'pdf' || kind === 'docx' || kind === 'image') capChars(draft, limits.chars);
  const texts = draft.chunks.map(chunk => chunk.text);
  const chunkCount = draft.packed?.count ?? draft.chunks.length;
  const charCount = draft.packed?.chars ?? texts.reduce((sum, text) => sum + text.length, 0);
  let state: DocStatus['state'] = draft.missing.length || draft.partialReason ? 'partial' : 'done';
  let reason = draft.partialReason;
  let reasonI18n = draft.partialReasonI18n;
  if (!chunkCount && state === 'done') { state = 'partial'; reason = '읽을 수 있는 글이 없어'; reasonI18n = docText('wireDocs.reason.noReadableText'); }
  const stored: StoredStatus = {
    kind, state, sourceVersion, version, ref,
    chunkCount, charCount, locKind: draft.locKind,
    missing: draft.missing, notes: draft.notes,
    ...(draft.missingI18n ? { missingI18n: draft.missingI18n } : {}),
    ...(draft.notesI18n ? { notesI18n: draft.notesI18n } : {}),
    ...(reason ? { reason } : {}),
    ...(reason && reasonI18n ? { reasonI18n } : {}),
    ...(draft.pages !== undefined ? { pages: draft.pages } : {}),
    ...(draft.blocks !== undefined ? { blocks: draft.blocks } : {}),
    ...(draft.lines !== undefined ? { lines: draft.lines } : {}),
    ...(draft.sheets ? { sheets: draft.sheets } : {}),
    ...(draft.ocr ? { ocr: { units: draft.ocr.units, confidence: Math.round(draft.ocr.confidenceSum / draft.ocr.units * 10) / 10, blurry: draft.ocr.blurry } } : {}),
    ...(status.size !== undefined ? { size: status.size } : {}),
  };
  await writeArchive(request.root, request.tmpName, {
    version, extractor: extractorVersionFor(kind), status: stored, chunks: draft.chunks, packed: draft.packed, index: draft.packed?.index ?? buildIndex(texts),
    ...(draft.blockTable ? { blocks: draft.blockTable } : {}), ...(draft.previewHtml !== undefined ? { previewHtml: draft.previewHtml } : {}),
  });
  if (kind === 'text') rememberText(request.path, request.root, sourceVersion, bytes);
  // A pin can arrive while the cleanup runs, also during a step that does not yield, so each lookup takes them in first.
  if (!request.temp) await evict(request.root, request.cacheLimit, { has: name => { catchUp(); return request.pinned.includes(name); } }, version).catch(() => 0);
  return finish({ ...stored, ...base });
}

/** Cache unreadable files to avoid repeated reads. Use force to retry. */
async function saveFailure(request: ExtractRequest, base: { sourceVersion: string; version: string; ref: { version: string; root?: string } }, finish: (patch: Partial<DocStatus>) => DocStatus, kind: DocKind, reason: string, reasonI18n?: WireText): Promise<DocStatus> {
  const stored: StoredStatus = { kind, state: 'failed', ...base, chunkCount: 0, charCount: 0, missing: [], notes: [], reason, ...(reasonI18n ? { reasonI18n } : {}) };
  // Wrap buildIndex so the same catch handles synchronous throws when the native index module is missing.
  await Promise.resolve().then(() => writeArchive(request.root, request.tmpName, { version: base.version, extractor: extractorVersionFor(kind), status: stored, chunks: [], index: buildIndex([]) })).catch(() => 0);
  return finish({ ...stored });
}
