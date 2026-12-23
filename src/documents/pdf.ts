import { extractNative, extractionCancelled, reader, interrupt, type PdfImage } from './native';
import { JobTimeout, Unreadable, addMissing, addNote, countList, docText, groupedNumber, numberRanges, setPartialReason, type Draft, type ExtractContext } from './context';
import { OcrEngineError, ocrImage } from './ocr';
import { rawPixels } from './png';
import { BLURRY_BELOW, SCAN_PAGE_CHARS } from './types';

const rangeText = (pages: number[]): string => {
  const out: string[] = [];
  for (let i = 0; i < pages.length;) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j += 1;
    out.push(j > i ? `${pages[i]}~${pages[j]}쪽` : `${pages[i]}쪽`);
    i = j + 1;
  }
  return out.join(', ');
};

function noteImages(draft: Draft, imageNotes: Array<{ page: number; count: number }>) {
  if (!imageNotes.length) return;
  const shown = imageNotes.slice(0, 20).map(item => `${item.page}쪽 ${item.count}개`).join(', ');
  const neutral = countList(imageNotes);
  addNote(draft, `쪽 안 그림 속 글은 읽지 않았어(${shown}${imageNotes.length > 20 ? ` 외 ${imageNotes.length - 20}쪽` : ''})`,
    neutral.more ? docText('wireDocs.note.pdfImagesNotReadMore', neutral) : docText('wireDocs.note.pdfImagesNotRead', { list: neutral.list }));
}

function openError(detail: string) {
  return new Unreadable(`PDF 를 열지 못했어: ${detail}`, docText('wireDocs.error.pdfOpenFailed', { detail }));
}

export async function extractPdf(bytes: Buffer, ctx: ExtractContext): Promise<Draft> {
  const pdf = extractNative(() => reader.readPdf(bytes, ctx.limits.chunkChars, ctx.limits.chars, ctx.limits.pdfPages, interrupt, SCAN_PAGE_CHARS));
  if (pdf === 3) throw new Unreadable('비밀번호가 걸린 PDF 라서 읽지 못했어', docText('wireDocs.error.pdfPassword'));
  if (pdf === 1) throw openError('The PDF file is empty, i.e. its size is zero bytes.');
  if (pdf === 2) throw openError('Invalid PDF structure.');
  if (!pdf) throw openError('Unsupported PDF structure.');

  const total = pdf.pages;
  const draft: Draft = { chunks: [], locKind: 'page', notes: [], missing: [], pages: total };
  const pageLimit = Math.min(total, ctx.limits.pdfPages);
  if (total > pageLimit) addMissing(draft, `${pageLimit + 1}~${total}쪽은 PDF 쪽 수 한도(${ctx.limits.pdfPages}쪽)를 넘어 읽지 않았어`, docText('wireDocs.missing.pdfPageLimit', { pages: `${pageLimit + 1}-${total}`, limit: ctx.limits.pdfPages }));
  if (!('source' in pdf)) {
    ctx.progress(pageLimit, pageLimit, '쪽', docText('wireDocs.unit.page'));
    draft.packed = pdf;
    if (draft.missing.length) setPartialReason(draft, '읽지 못한 쪽이 있어', docText('wireDocs.reason.unreadablePages'));
    if (pdf.imageNotes) noteImages(draft, pdf.imageNotes);
    return draft;
  }

  const codec = new reader.PdfDocument(total, pdf.readable, SCAN_PAGE_CHARS, ctx.limits.ocrPages,
    TINY_PIXELS, PAGE_IMAGE_CAP, BLURRY_BELOW);
  const last = codec.last;
  let stopAt = 0;
  for (let n = 1; n <= last; n += 1) {
    try {
      ctx.check();
    } catch (error) {
      if (!(error instanceof JobTimeout)) throw error;
      stopAt = n;
      break;
    }
    ctx.progress(n - 1, last, '쪽', docText('wireDocs.unit.page'));
    const request = extractNative(() => codec.paint(bytes, pdf.source, interrupt));
    if (!request) throw openError('Unsupported PDF page.');
    if (request.ocr) {
      const result = await recognize(request.images, ctx);
      result.failed ||= request.failed;
      codec.supply(result);
    }
  }

  const result = extractNative(() => codec.finish(ctx.limits.chunkChars, ctx.limits.chars, interrupt));
  const { imageNotes, unreadable, blurry, ocrSkipped, blank, overCap, lost, tinyNotes, skippedCount } = result;
  draft.packed = result.packed;
  if (last < pageLimit) draft.packed.dropped = [draft.packed.dropped?.[0] ?? last + 1, pageLimit];
  if (result.units) draft.ocr = { units: result.units, confidenceSum: result.confidenceSum, blurry: blurry.length };
  ctx.progress(last, last, '쪽', docText('wireDocs.unit.page'));
  if (stopAt) {
    const rest = Array.from({ length: last - stopAt + 1 }, (_, i) => stopAt + i);
    addMissing(draft, `${rangeText(rest)}은 작업 시간 한도를 넘어 읽지 않았어`, docText('wireDocs.missing.timeLimit', { pages: numberRanges(rest) }));
  }
  if (skippedCount) addNote(draft, '시간을 아끼려고 일부 글 쪽은 안에 든 그림 수를 세지 않았어', docText('wireDocs.note.pdfCountSkipped'));
  noteImages(draft, imageNotes);
  if (unreadable.length) addMissing(draft, `${rangeText(unreadable)}은 그림에서 글을 꺼내지 못했어`, docText('wireDocs.missing.pdfImageNoText', { pages: numberRanges(unreadable) }));
  if (ocrSkipped.length) addMissing(draft, `${rangeText(ocrSkipped)}은 스캔 글 읽기(OCR) 한도(파일당 ${ctx.limits.ocrPages}쪽)를 넘어 읽지 않았어`, docText('wireDocs.missing.ocrLimit', { pages: numberRanges(ocrSkipped), limit: ctx.limits.ocrPages }));
  const listOf = (items: Array<{ page: number; count: number }>) => `${items.slice(0, 20).map(item => `${item.page}쪽 ${item.count}개`).join(', ')}${items.length > 20 ? ` 외 ${items.length - 20}쪽` : ''}`;
  if (overCap.length) {
    const neutral = countList(overCap);
    addMissing(draft, `쪽당 그림 읽기 한도(${PAGE_IMAGE_CAP}장)를 넘은 그림은 읽지 않았어(${listOf(overCap)})`,
      neutral.more ? docText('wireDocs.missing.pdfImageCapMore', { ...neutral, cap: PAGE_IMAGE_CAP }) : docText('wireDocs.missing.pdfImageCap', { list: neutral.list, cap: PAGE_IMAGE_CAP }));
  }
  if (lost.length) {
    const neutral = countList(lost);
    addMissing(draft, `그림 연산 수보다 꺼낸 그림이 적어 읽지 못한 그림이 있어(${listOf(lost)})`,
      neutral.more ? docText('wireDocs.missing.pdfImageLostMore', neutral) : docText('wireDocs.missing.pdfImageLost', { list: neutral.list }));
  }
  if (tinyNotes.length) {
    const neutral = countList(tinyNotes);
    addNote(draft, `작은 그림(${TINY_PIXELS.toLocaleString('ko-KR')}화소 미만, 장식으로 봄)은 읽지 않았어(${listOf(tinyNotes)})`,
      neutral.more ? docText('wireDocs.note.pdfTinyImagesMore', { ...neutral, pixels: groupedNumber(TINY_PIXELS) }) : docText('wireDocs.note.pdfTinyImages', { list: neutral.list, pixels: groupedNumber(TINY_PIXELS) }));
  }
  if (blank.length) addNote(draft, `${rangeText(blank)}은 그림에서 글을 찾지 못했어(빈 쪽일 수 있어)`, docText('wireDocs.note.pdfBlankPages', { pages: numberRanges(blank) }));
  if (blurry.length) addNote(draft, `${rangeText(blurry)}은 글자가 흐리게 읽혔어(신뢰도 ${BLURRY_BELOW} 미만)`, docText('wireDocs.note.pdfBlurry', { pages: numberRanges(blurry), below: BLURRY_BELOW }));
  if (draft.missing.length) setPartialReason(draft, '읽지 못한 쪽이 있어', docText('wireDocs.reason.unreadablePages'));
  return draft;
}

/** Per-page OCR image limit. Record excess images as missing. */
const PAGE_IMAGE_CAP = 16;
/** Skip images below this pixel count as decorative and note how many were skipped. */
const TINY_PIXELS = 10_000;

async function recognize(picked: PdfImage[], ctx: ExtractContext) {
  const texts: string[] = [];
  const scores: number[] = [];
  let failed = false;
  for (const image of picked) {
    const input = rawPixels(image, ctx.limits.imagePixels);
    if (!input) { failed = true; continue; }
    try {
      const result = await ocrImage(input, ctx.limits.ocrPageMs);
      if (result.text) { texts.push(result.text); scores.push(result.confidence); }
    } catch (error) {
      // Only cancellation, job timeout or engine failure stops the entire PDF. Mark only the affected page missing for an unreadable image.
      if (error === extractionCancelled || error instanceof JobTimeout || error instanceof OcrEngineError) throw error;
      failed = true;
    }
  }
  return { texts, scores, failed };
}
